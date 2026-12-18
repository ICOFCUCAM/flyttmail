import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { loadConfig, type WarmupSettings } from '../src/config.ts';
import { openDatabase } from '../src/db.ts';
import { nextLimit, reserve, settle, warmupStatus, utcDay, type WarmupDay, type DayHealth } from '../src/services/warmup.ts';
import type { Provider } from '../src/services/providers.ts';

const w: WarmupSettings = loadConfig({ WARMUP_PROVIDERS: 'smtp' }).warmup;
const day = (o: Partial<WarmupDay>): WarmupDay => ({ pool: 'own', day: '2027-01-01', step: 0, cap: 200, used: 200, broadcast_used: 0, reason: '', created_at: '', ...o });
const health = (sent: number, hardBounces = 0, complaints = 0): DayHealth => ({ sent, hardBounces, complaints, bounceRate: hardBounces / sent, complaintRate: complaints / sent });

test('warm-up defaults follow the runbook table: 200,200,500,500,1000,1000,1000 then ×1.5', () => {
  assert.deepEqual(w.schedule, [200, 200, 500, 500, 1000, 1000, 1000]);
  assert.equal(w.growth, 1.5);
  assert.equal(loadConfig({}).warmup.providers.length, 0, 'off unless WARMUP_PROVIDERS is set');
});

test('warm-up limit: starts small, grows on clean full days, then ×1.5 up to the target', () => {
  assert.deepEqual(nextLimit(w, undefined, undefined), { step: 0, cap: 200, reason: 'start of warm-up' });
  let prev = day({ step: 0, cap: 200, used: 200 });
  const caps: number[] = [];
  for (let i = 0; i < 20; i++) {
    const n = nextLimit(w, prev, health(prev.used));
    caps.push(n.cap);
    prev = day({ step: n.step, cap: n.cap, used: n.cap });
  }
  assert.deepEqual(caps.slice(0, 8), [200, 500, 500, 1000, 1000, 1000, 1500, 2250]);
  assert.equal(caps.at(-1), 50_000);
  assert.equal(nextLimit(w, day({ step: 30, cap: 50_000, used: 50_000 }), health(50_000)).reason, 'at target');
});

test('warm-up limit: holds when under-used or rates too high, halves when much too high', () => {
  assert.match(nextLimit(w, day({ cap: 1000, used: 300, step: 3 }), health(300)).reason, /^held: .* used 300 of 1000/);
  const bounced = nextLimit(w, day({ cap: 1000, used: 1000, step: 3 }), health(1000, 30));
  assert.deepEqual([bounced.cap, bounced.step], [1000, 3]);
  assert.match(bounced.reason, /hard bounces 3%/);
  assert.equal(nextLimit(w, day({ cap: 1000, used: 1000 }), health(1000, 0, 2)).cap, 1000, 'complaints 0.2% > 0.1%: hold');
  const severe = nextLimit(w, day({ cap: 1000, used: 1000, step: 3 }), health(1000, 60));
  assert.deepEqual([severe.cap, severe.step], [500, 2]);
  assert.equal(nextLimit(w, day({ cap: 200, used: 200 }), health(200, 40)).cap, 200, 'never below the first step');
  assert.equal(nextLimit(w, day({ cap: 200, used: 40 }), health(40, 10)).reason.startsWith('held: 2027-01-01 used'), true, 'below minSample rates are not judged');
});

test('reserve/settle: the daily limit, the broadcast share, and release of unused room', () => {
  const db = openDatabase(':memory:');
  const at = new Date('2027-01-01T10:00:00Z');
  assert.ok(reserve(db, w, 150, false, at));
  assert.equal(reserve(db, w, 51, false, at), undefined, '150 + 51 > 200');
  const r = reserve(db, w, 50, false, at)!;
  settle(db, r, 20); // only 20 accepted: 30 come back
  assert.ok(reserve(db, w, 30, false, at));
  assert.equal(reserve(db, w, 1, false, at), undefined);
  // Next day: yesterday was fully used and clean → 200 again (step 1), broadcasts at most half.
  const next = new Date('2027-01-02T00:05:00Z');
  assert.ok(reserve(db, w, 100, true, next));
  assert.equal(reserve(db, w, 1, true, next), undefined, 'broadcast share used up');
  assert.ok(reserve(db, w, 100, false, next), 'transactional mail still fits');
  const s = warmupStatus(db, w, next) as { today: { limit: number; used: number; broadcast_used: number }; history: unknown[] };
  assert.deepEqual([s.today.limit, s.today.used, s.today.broadcast_used, s.history.length], [200, 200, 100, 2]);
});

const recipients = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}${i}@example.org`);
const accepting = (name: 'smtp' | 'ses'): Provider & { got: number } => {
  const p = {
    name,
    got: 0,
    async deliver(m: { envelope: { to: string[] } }) {
      p.got += m.envelope.to.length;
      return { provider: name, final: false, messageId: 'q', results: m.envelope.to.map((r) => ({ recipient: r, outcome: 'accepted' as const })) };
    },
  };
  return p;
};

test('worker: over the limit, mail waits for the next UTC day (not an attempt)', async () => {
  const own = accepting('smtp');
  const t = await setup({ providers: [own], config: { warmup: { ...w, schedule: [50], targetDaily: 50, groups: [] } } });
  await t.verifiedDomain();
  const ids: string[] = [];
  for (const tag of ['a', 'b', 'c']) ids.push((await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: recipients(25, tag), subject: 's', text: 't' })).body.id);
  await t.work();
  assert.equal(own.got, 50);
  const held = t.db.prepare('SELECT status, attempts, next_attempt_at FROM emails WHERE id = ?').get(ids[2]) as { status: string; attempts: number; next_attempt_at: string };
  assert.equal(held.status, 'queued');
  assert.equal(held.attempts, 0);
  assert.ok(held.next_attempt_at >= `${utcDay(new Date(Date.now() + 86_400_000))}T00:00:00`, 'next UTC day');
  const ev = t.db.prepare("SELECT data_json FROM email_events WHERE email_id = ? AND type = 'email.delivery_delayed'").all(ids[2]) as { data_json: string }[];
  assert.equal(ev.length, 25);
  assert.equal(JSON.parse(ev[0].data_json).reason, 'warmup_daily_limit');
  const status = await t.app.inject({ method: 'GET', url: '/admin/warmup', headers: { authorization: 'Bearer admin-secret' } });
  assert.deepEqual([status.json().today.limit, status.json().today.used, status.json().today.remaining], [50, 50, 0]);
});

test('worker: over the limit, mail overflows to a fallback relay when the chain has one (D-23)', async () => {
  const own = accepting('smtp');
  const relay = accepting('ses');
  const t = await setup({ providers: [own, relay], config: { warmup: { ...w, schedule: [50], targetDaily: 50, groups: [] } } });
  await t.verifiedDomain();
  for (const tag of ['a', 'b', 'c']) await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: recipients(25, tag), subject: 's', text: 't' });
  await t.work();
  assert.deepEqual([own.got, relay.got], [50, 25]);
});

test('worker: only recipients the own MTA accepted count toward the limit', async () => {
  const rejecting: Provider = { name: 'smtp', deliver: async (m) => ({ provider: 'smtp', final: false, messageId: 'q', results: m.envelope.to.map((r, i) => ({ recipient: r, outcome: i < 5 ? ('accepted' as const) : ('bounced' as const), response: '550' })) }) };
  const t = await setup({ providers: [rejecting], config: { warmup: { ...w, schedule: [50], targetDaily: 50, groups: [] } } });
  await t.verifiedDomain();
  await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: recipients(20, 'x'), subject: 's', text: 't' });
  await t.work();
  assert.equal((warmupStatus(t.db, t.config.warmup) as { today: { used: number } }).today.used, 5);
});

test('config: production refuses own IPs without a warm-up setting; validates the schedule', () => {
  const prod = { NODE_ENV: 'production', SIGNING_SECRET: 'x'.repeat(32), DELIVERY_PROVIDERS: 'smtp', SMTP_DSN: 'true' };
  assert.throws(() => loadConfig(prod), /WARMUP_PROVIDERS/);
  assert.deepEqual(loadConfig({ ...prod, WARMUP_PROVIDERS: 'smtp' }).warmup.providers, ['smtp']);
  assert.deepEqual(loadConfig({ ...prod, WARMUP_PROVIDERS: 'none' }).warmup.providers, []);
  assert.doesNotThrow(() => loadConfig({ ...prod, DELIVERY_PROVIDERS: 'log', SMTP_DSN: 'false' }), 'not own IPs');
  assert.throws(() => loadConfig({ WARMUP_SCHEDULE: '20,40' }), /start at 50/);
  assert.throws(() => loadConfig({ WARMUP_SCHEDULE: '500,200' }), /not decrease/);
  assert.throws(() => loadConfig({ WARMUP_GROWTH: '1' }), /WARMUP_GROWTH/);
  assert.throws(() => loadConfig({ WARMUP_TARGET_DAILY: '100' }), /WARMUP_TARGET_DAILY/);
  assert.throws(() => loadConfig({ WARMUP_PROVIDERS: 'smtp,carrier-pigeon' }), /unknown provider/);
});

import { groupByName, groupByMx, classifyDomains, cachedGroup } from '../src/services/mailbox-providers.ts';
import { fakeDns } from './helpers.ts';

test('mailbox providers: consumer domains by name, business domains by MX (cached)', async () => {
  assert.equal(groupByName('gmail.com'), 'gmail');
  assert.equal(groupByName('Hotmail.co.uk'), 'microsoft');
  assert.equal(groupByName('outlook.com'), 'microsoft');
  assert.equal(groupByName('yahoo.no'), 'yahoo');
  assert.equal(groupByName('aol.com'), 'yahoo');
  assert.equal(groupByName('acme.no'), undefined);
  assert.equal(groupByMx(['aspmx.l.google.com.', 'alt1.aspmx.l.google.com']), 'gmail');
  assert.equal(groupByMx(['smtp.google.com']), 'gmail');
  assert.equal(groupByMx(['acme-no.mail.protection.outlook.com']), 'microsoft');
  assert.equal(groupByMx(['mx-eu.mail.am0.yahoodns.net']), 'yahoo');
  assert.equal(groupByMx(['mx1.domeneshop.no']), 'other');
  assert.equal(groupByMx(['evilgoogle.com']), 'other', 'suffix match on a label boundary');

  const db = openDatabase(':memory:');
  const dns = fakeDns();
  dns.mx.set('workspace.test', 'aspmx.l.google.com');
  dns.mx.set('m365.test', 'm365-test.mail.protection.outlook.com');
  let lookups = 0;
  const counting = { ...dns, resolveMx: async (n: string) => (lookups++, dns.resolveMx(n)) };
  const m = await classifyDomains(db, ['workspace.test', 'm365.test', 'gmail.com', 'nomx.test'], counting);
  assert.deepEqual(Object.fromEntries(m), { 'workspace.test': 'gmail', 'm365.test': 'microsoft', 'gmail.com': 'gmail', 'nomx.test': 'other' });
  assert.equal(lookups, 3, 'no lookup for gmail.com');
  await classifyDomains(db, ['workspace.test', 'm365.test'], counting);
  assert.equal(lookups, 3, 'second time from the cache');
  assert.equal(cachedGroup(db, 'm365.test'), 'microsoft');
  assert.equal(cachedGroup(db, 'nomx.test'), 'other');
});

test('per-provider limits: each group gets groupShare of the schedule; an email must fit all its groups', () => {
  const db = openDatabase(':memory:');
  const at = new Date('2027-01-01T10:00:00Z');
  // Total 200, Gmail/Microsoft/Yahoo 100 each on day 1.
  assert.ok(reserve(db, w, { gmail: 50 }, false, at));
  assert.ok(reserve(db, w, { gmail: 50 }, false, at));
  assert.equal(reserve(db, w, { gmail: 1 }, false, at), undefined, 'Gmail full at 100');
  assert.equal(reserve(db, w, { gmail: 1, other: 1 }, false, at), undefined, 'all or nothing');
  assert.ok(reserve(db, w, { microsoft: 50, other: 49 }, false, at), 'other groups still flow');
  assert.equal(reserve(db, w, { other: 2 }, false, at), undefined, 'total 200 reached (100 + 99 + 2)');
  const s = warmupStatus(db, w, at) as { today: { used: number }; groups: Record<string, { limit: number; used: number }> };
  assert.equal(s.today.used, 199);
  assert.deepEqual([s.groups.gmail.limit, s.groups.gmail.used, s.groups.microsoft.used, s.groups.yahoo.used], [100, 100, 50, 0]);
});

test('per-provider limits: settle releases per group; groups grow and hold on their own numbers', async () => {
  const db = openDatabase(':memory:');
  const d1 = new Date('2027-01-01T10:00:00Z');
  const r = reserve(db, w, { gmail: 40, microsoft: 40 }, false, d1)!;
  settle(db, r, { gmail: 40, microsoft: 10 });
  const s1 = warmupStatus(db, w, d1) as { groups: Record<string, { used: number }> };
  assert.deepEqual([s1.groups.gmail.used, s1.groups.microsoft.used], [40, 10]);
  assert.throws(() => settle(db, r, 5), /per group/);

  // Fill Gmail and Microsoft on day 1; Microsoft recipients then hard-bounce at 4%.
  reserve(db, w, { gmail: 60, microsoft: 50 }, false, d1);
  reserve(db, w, { microsoft: 40 }, false, d1);
  db.exec("INSERT INTO accounts (id, name, plan, created_at) VALUES ('acc_1','A','business','2027-01-01T00:00:00Z')");
  db.exec("INSERT INTO emails (id, account_id, from_addr, to_json, subject, status, next_attempt_at, created_at, provider) VALUES ('em_1','acc_1','a@acme.test','[]','s','sent','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z','smtp')");
  for (let i = 0; i < 4; i++) {
    db.prepare("INSERT INTO email_events (id, account_id, email_id, type, recipient, data_json, created_at) VALUES (?, 'acc_1', 'em_1', 'email.bounced', ?, '{\"type\":\"hard\"}', '2027-01-01T12:00:00Z')").run(`evt_${i}`, `u${i}@outlook.com`);
  }
  const d2 = new Date('2027-01-02T08:00:00Z');
  const s2 = warmupStatus(db, w, d2) as { groups: Record<string, { limit: number; reason: string }> };
  assert.equal(s2.groups.gmail.limit, 100, 'Gmail: clean, grows to the next step (step 1 is 200 × 0.5)');
  assert.match(s2.groups.gmail.reason, /^grew/);
  assert.equal(s2.groups.microsoft.limit, 100);
  assert.match(s2.groups.microsoft.reason, /^held: .*hard bounces 4%/);
});

test('worker: Gmail recipients wait when the Gmail limit is full, others still go', async () => {
  const own = accepting('smtp');
  const t = await setup({ providers: [own], config: { warmup: { ...w, schedule: [100], targetDaily: 100, groups: ['gmail'], groupShare: 0.5 } } });
  t.dns.mx.set('workspace.test', 'aspmx.l.google.com');
  await t.verifiedDomain();
  const send = async (to: string[]) => (await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to, subject: 's', text: 't' })).body.id as string;
  const a = await send(recipients(30, 'g').map((r) => r.replace('example.org', 'gmail.com')));
  const b = await send(recipients(30, 'w').map((r) => r.replace('example.org', 'workspace.test')));
  const c = await send(recipients(30, 'o'));
  await t.work();
  const status = (id: string) => (t.db.prepare('SELECT status FROM emails WHERE id = ?').get(id) as { status: string }).status;
  assert.deepEqual([status(a), status(b), status(c)], ['sent', 'queued', 'sent'], 'Workspace domain is Gmail by MX: 30 + 30 > 50');
  assert.equal(own.got, 60);
});

test('config: WARMUP_GROUPS and WARMUP_GROUP_SHARE are checked', () => {
  assert.deepEqual(loadConfig({}).warmup.groups, ['gmail', 'microsoft', 'yahoo']);
  assert.deepEqual(loadConfig({ WARMUP_GROUPS: 'none' }).warmup.groups, []);
  assert.throws(() => loadConfig({ WARMUP_GROUPS: 'gmail,proton' }), /unknown mailbox provider/);
  assert.throws(() => loadConfig({ WARMUP_GROUP_SHARE: '0' }), /WARMUP_GROUP_SHARE/);
  assert.throws(() => loadConfig({ WARMUP_SCHEDULE: '60,100' }), /× WARMUP_GROUP_SHARE must start at 50/);
  assert.doesNotThrow(() => loadConfig({ WARMUP_SCHEDULE: '60,100', WARMUP_GROUPS: 'none' }));
});

// --- Per-IP pools (WARMUP_IP_POOLS) ---------------------------------------------------------------

const pooled: WarmupSettings = { ...w, schedule: [100, 200], targetDaily: 1000, groups: [], ipPools: ['ip1', 'ip2'] };
type PoolStatus = { today: { limit: number; used: number; reason: string }; groups: Record<string, { limit: number; used: number }> };
type PooledStatus = { today: { limit: number; used: number }; ip_pools: Record<string, PoolStatus> };

function sentEmail(db: ReturnType<typeof openDatabase>, id: string, pool: string | null, bounces: number, at = '2027-01-01T12:00:00Z') {
  db.exec("INSERT OR IGNORE INTO accounts (id, name, plan, created_at) VALUES ('acc_1','A','business','2027-01-01T00:00:00Z')");
  db.prepare("INSERT INTO emails (id, account_id, from_addr, to_json, subject, status, next_attempt_at, created_at, provider, ip_pool) VALUES (?, 'acc_1', 'a@acme.test', '[]', 's', 'sent', ?, ?, 'smtp', ?)").run(id, at, at, pool);
  for (let i = 0; i < bounces; i++) {
    db.prepare("INSERT INTO email_events (id, account_id, email_id, type, recipient, data_json, created_at) VALUES (?, 'acc_1', ?, 'email.bounced', ?, '{\"type\":\"hard\"}', ?)").run(`evt_${id}_${i}`, id, `u${i}@outlook.com`, at);
  }
}

test('IP pools: each IP has its own limit; mail goes to the pool with the most room left', () => {
  const db = openDatabase(':memory:');
  const at = new Date('2027-01-01T10:00:00Z');
  assert.equal(reserve(db, pooled, 50, false, at)!.pool, 'ip1');
  assert.equal(reserve(db, pooled, 50, false, at)!.pool, 'ip2', 'ip1 is half used, ip2 empty');
  const r = reserve(db, pooled, 40, false, at)!;
  assert.equal(r.pool, 'ip1', 'a tie goes to the first pool');
  settle(db, r, 10); // 30 come back to ip1, not ip2
  assert.equal(reserve(db, pooled, 45, false, at)!.pool, 'ip2');
  assert.equal(reserve(db, pooled, 40, false, at)!.pool, 'ip1', 'ip1 has 40 left after the release');
  assert.equal(reserve(db, pooled, 6, false, at), undefined, 'no pool has 6 left (0 and 5): one email is never split');
  const s = warmupStatus(db, pooled, at) as PooledStatus;
  assert.deepEqual([s.ip_pools.ip1.today.used, s.ip_pools.ip2.today.used, s.today.limit, s.today.used], [100, 95, 200, 195]);
});

test('IP pools: each IP is judged on its own bounces; a new IP starts at the first step', () => {
  const db = openDatabase(':memory:');
  const d1 = new Date('2027-01-01T10:00:00Z');
  reserve(db, pooled, 50, false, d1);
  reserve(db, pooled, 50, false, d1);
  reserve(db, pooled, 50, false, d1);
  reserve(db, pooled, 50, false, d1); // both pools full: 100 each
  sentEmail(db, 'em_1', 'ip1', 4); // 4% hard bounces from ip1's mail
  sentEmail(db, 'em_2', 'ip2', 0);
  const d2 = new Date('2027-01-02T08:00:00Z');
  const s = warmupStatus(db, pooled, d2) as PooledStatus;
  assert.equal(s.ip_pools.ip1.today.limit, 100);
  assert.match(s.ip_pools.ip1.today.reason, /^held: .*hard bounces 4%/);
  assert.equal(s.ip_pools.ip2.today.limit, 200);
  assert.match(s.ip_pools.ip2.today.reason, /^grew/);

  const three = { ...pooled, ipPools: ['ip1', 'ip2', 'ip3'] };
  const s3 = warmupStatus(db, three, d2) as PooledStatus;
  assert.deepEqual([s3.ip_pools.ip3.today.limit, s3.ip_pools.ip3.today.reason], [100, 'start of warm-up']);
  const order = [1, 2, 3].map(() => reserve(db, three, 50, false, d2)!.pool);
  assert.deepEqual(order, ['ip1', 'ip2', 'ip3'], 'the new IP gets mail as soon as it has the most room');
});

test('IP pools: mailbox-provider limits are per IP; mail from before pools counts for "own"', () => {
  const db = openDatabase(':memory:');
  const d1 = new Date('2027-01-01T10:00:00Z');
  const p = { ...pooled, groups: ['gmail' as const], groupShare: 0.5 };
  assert.equal(reserve(db, p, { gmail: 50 }, false, d1)!.pool, 'ip1');
  assert.equal(reserve(db, p, { gmail: 50 }, false, d1)!.pool, 'ip2');
  assert.equal(reserve(db, p, { gmail: 1 }, false, d1), undefined, 'Gmail is full (50) at both IPs');
  assert.equal(reserve(db, p, { other: 50 }, false, d1)!.pool, 'ip1');
  const s = warmupStatus(db, p, d1) as PooledStatus;
  assert.deepEqual([s.ip_pools.ip1.groups.gmail.used, s.ip_pools.ip2.groups.gmail.used], [50, 50]);

  // The single-IP pool 'own' with bounces from emails that have no pool recorded: they are its own.
  const legacy = openDatabase(':memory:');
  const one = { ...pooled, ipPools: ['own', 'ip2'] };
  reserve(legacy, one, 50, false, d1);
  reserve(legacy, one, 50, false, d1);
  reserve(legacy, one, 50, false, d1);
  reserve(legacy, one, 50, false, d1);
  sentEmail(legacy, 'em_old', null, 4);
  const s2 = warmupStatus(legacy, one, new Date('2027-01-02T08:00:00Z')) as PooledStatus;
  assert.match(s2.ip_pools.own.today.reason, /^held: .*hard bounces 4%/);
  assert.match(s2.ip_pools.ip2.today.reason, /^grew/);
});

test('worker: the own MTA is told the IP pool; the email records it for later bounces', async () => {
  const pools: (string | undefined)[] = [];
  const own: Provider = {
    name: 'smtp',
    deliver: async (m) => {
      pools.push(m.ipPool);
      return { provider: 'smtp', final: false, messageId: 'q', results: m.envelope.to.map((r) => ({ recipient: r, outcome: 'accepted' as const })) };
    },
  };
  const t = await setup({ providers: [own], config: { warmup: { ...pooled } } });
  await t.verifiedDomain();
  const ids: string[] = [];
  for (const tag of ['a', 'b', 'c']) ids.push((await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: recipients(40, tag), subject: 's', text: 't' })).body.id);
  await t.work();
  assert.deepEqual(pools, ['ip1', 'ip2', 'ip1']);
  const poolOf = (id: string) => (t.db.prepare('SELECT ip_pool FROM emails WHERE id = ?').get(id) as { ip_pool: string }).ip_pool;
  assert.deepEqual(ids.map(poolOf), ['ip1', 'ip2', 'ip1']);
  const st = await t.app.inject({ method: 'GET', url: '/admin/warmup', headers: { authorization: 'Bearer admin-secret' } });
  assert.deepEqual([st.json().ip_pools.ip1.today.used, st.json().ip_pools.ip2.today.used], [80, 40]);

  const single = await setup({ providers: [own], config: { warmup: { ...pooled, ipPools: [] } } });
  await single.verifiedDomain();
  await single.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'x@example.org', subject: 's', text: 't' });
  await single.work();
  assert.equal(pools.at(-1), undefined, 'one IP: no pool header');
});

test('config and database: WARMUP_IP_POOLS is checked; old databases get the ip_pool column', async () => {
  assert.deepEqual(loadConfig({ WARMUP_PROVIDERS: 'smtp', WARMUP_IP_POOLS: 'ip1, ip2' }).warmup.ipPools, ['ip1', 'ip2']);
  assert.deepEqual(loadConfig({}).warmup.ipPools, []);
  assert.throws(() => loadConfig({ WARMUP_PROVIDERS: 'smtp', WARMUP_IP_POOLS: 'IP 1' }), /not a valid pool name/);
  assert.throws(() => loadConfig({ WARMUP_PROVIDERS: 'smtp', WARMUP_IP_POOLS: 'own:gmail' }), /not a valid pool name/);
  assert.throws(() => loadConfig({ WARMUP_PROVIDERS: 'smtp', WARMUP_IP_POOLS: 'ip1,ip1' }), /named twice/);
  assert.throws(() => loadConfig({ WARMUP_IP_POOLS: 'ip1' }), /needs WARMUP_PROVIDERS=smtp/);
  assert.throws(() => loadConfig({ WARMUP_PROVIDERS: 'smtp,ses', WARMUP_IP_POOLS: 'ip1' }), /needs WARMUP_PROVIDERS=smtp/);

  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const file = `${mkdtempSync(`${tmpdir()}/fm-db-`)}/old.db`;
  const old = openDatabase(file);
  old.exec('ALTER TABLE emails DROP COLUMN ip_pool'); // as created before this column existed
  old.close();
  const db = openDatabase(file);
  const cols = (db.prepare('PRAGMA table_info(emails)').all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols.includes('ip_pool'));
  db.close();
});

test('X-Flyttmail-Pool cannot be set by customers', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const res = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'x@example.org', subject: 's', text: 't', headers: { 'X-Flyttmail-Pool': 'ip2' } });
  assert.equal(res.status, 422);
});

// --- Dedicated IPs (plan feature dedicated_ip) ---------------------------------------------------------

import { createAccount } from '../src/auth.ts';
import { poolsFor } from '../src/services/warmup.ts';

test('dedicated IPs: an account sends only from its own pools, everyone else only from the shared ones', async () => {
  const pools: { pool?: string; to: string }[] = [];
  const own: Provider = {
    name: 'smtp',
    deliver: async (m) => {
      pools.push({ pool: m.ipPool, to: m.envelope.to[0] });
      return { provider: 'smtp', final: false, messageId: 'q', results: m.envelope.to.map((r) => ({ recipient: r, outcome: 'accepted' as const })) };
    },
  };
  const t = await setup({ plan: 'enterprise', providers: [own], config: { warmup: { ...pooled, ipPools: ['ip1', 'ip2', 'ip3'] } } });
  const admin = (method: string, url: string, payload?: object) =>
    t.app.inject({ method: method as 'GET', url, payload, headers: { authorization: 'Bearer admin-secret' } });
  const assigned = await admin('PUT', '/admin/ip-pools/ip2', { account_id: t.account.id });
  assert.equal(assigned.statusCode, 200);
  assert.deepEqual(assigned.json(), { pool: 'ip2', dedicated_to: t.account.id });

  const other = createAccount(t.db, 'Other AB', 'business');
  assert.deepEqual(poolsFor(t.db, t.config.warmup, t.account.id), ['ip2']);
  assert.deepEqual(poolsFor(t.db, t.config.warmup, other.account.id), ['ip1', 'ip3']);

  await t.verifiedDomain();
  for (const tag of ['a', 'b']) await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: recipients(40, tag), subject: 's', text: 't' });
  // The other account (its own verified domain) sends through the shared pools only.
  const d = (await t.call('POST', '/v1/domains', { name: 'other.test' }, other.api_key.token)).body;
  for (const r of d.records) if (r.type === 'TXT') t.dns.txt.set(r.name, [...(t.dns.txt.get(r.name) ?? []), r.value]);
  await t.call('POST', `/v1/domains/${d.id}/verify`, {}, other.api_key.token);
  for (const tag of ['x', 'y']) await t.call('POST', '/v1/emails', { from: 'hi@other.test', to: recipients(40, tag), subject: 's', text: 't' }, other.api_key.token);
  await t.work();
  const by = (tag: string) => pools.filter((p) => p.to.startsWith(tag)).map((p) => p.pool);
  assert.deepEqual([...by('a'), ...by('b')], ['ip2', 'ip2'], 'the dedicated account: its own IP, even with ip1 and ip3 empty');
  assert.deepEqual([...by('x'), ...by('y')], ['ip1', 'ip3'], 'everyone else: the shared IPs, never ip2');

  // ip2 is full (80 of 100): the dedicated account's next 40 wait rather than use a shared IP.
  const held = (await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: recipients(40, 'c'), subject: 's', text: 't' })).body.id;
  await t.work();
  assert.equal(by('c').length, 0);
  assert.equal((t.db.prepare('SELECT status FROM emails WHERE id = ?').get(held) as { status: string }).status, 'queued');

  const status = (await admin('GET', '/admin/warmup')).json();
  assert.deepEqual([status.ip_pools.ip2.dedicated_to, status.ip_pools.ip1.dedicated_to], [t.account.id, null]);
  const list = (await admin('GET', '/admin/ip-pools')).json();
  assert.deepEqual(list.data.map((p: { pool: string; account_name: string | null }) => [p.pool, p.account_name]), [['ip1', null], ['ip2', 'Test AB'], ['ip3', null]]);
});

test('dedicated IPs: the admin rules', async () => {
  const t = await setup({ plan: 'enterprise', config: { warmup: { ...pooled } } });
  const admin = (method: string, url: string, payload?: object) =>
    t.app.inject({ method: method as 'GET', url, payload, headers: { authorization: 'Bearer admin-secret' } });
  const business = createAccount(t.db, 'Small AB', 'business');
  const big = createAccount(t.db, 'Big AB', 'enterprise');
  assert.equal((await t.app.inject({ method: 'PUT', url: '/admin/ip-pools/ip1', payload: { account_id: t.account.id } })).statusCode, 401);
  assert.equal((await admin('PUT', '/admin/ip-pools/ip9', { account_id: t.account.id })).statusCode, 404, 'not in WARMUP_IP_POOLS');
  assert.equal((await admin('PUT', '/admin/ip-pools/ip1', { account_id: business.account.id })).statusCode, 403, 'plan without dedicated_ip');
  assert.equal((await admin('PUT', '/admin/ip-pools/ip1', { account_id: t.account.id })).statusCode, 200);
  assert.equal((await admin('PUT', '/admin/ip-pools/ip1', { account_id: t.account.id })).statusCode, 200, 'again: no change');
  assert.equal((await admin('PUT', '/admin/ip-pools/ip1', { account_id: big.account.id })).statusCode, 409, 'taken');
  const last = await admin('PUT', '/admin/ip-pools/ip2', { account_id: big.account.id });
  assert.equal(last.statusCode, 409, 'ip2 is the last shared pool');
  assert.match(last.body, /last shared/);
  const downgrade = await admin('PATCH', `/admin/accounts/${t.account.id}`, { plan: 'business' });
  assert.equal(downgrade.statusCode, 409, 'release the dedicated IP before a plan without it');
  assert.equal((await admin('DELETE', '/admin/ip-pools/ip1')).statusCode, 200);
  assert.equal((await admin('DELETE', '/admin/ip-pools/ip1')).statusCode, 404);
  assert.equal((await admin('PATCH', `/admin/accounts/${t.account.id}`, { plan: 'business' })).statusCode, 200);
  const events = (t.db.prepare("SELECT type FROM security_events WHERE type LIKE 'account.dedicated_ip%' ORDER BY rowid").all() as { type: string }[]).map((e) => e.type);
  assert.deepEqual(events, ['account.dedicated_ip_assigned', 'account.dedicated_ip_released']);

  const single = await setup({ plan: 'enterprise', config: { warmup: { ...pooled, ipPools: [] } } });
  const r = await single.app.inject({ method: 'PUT', url: '/admin/ip-pools/own', payload: { account_id: single.account.id }, headers: { authorization: 'Bearer admin-secret' } });
  assert.equal(r.statusCode, 409, 'one IP: nothing to dedicate');
});

test('dedicated IPs: a dedicated pool dropped from WARMUP_IP_POOLS holds that account\'s mail, never falls back to shared', () => {
  const db = openDatabase(':memory:');
  const { account } = createAccount(db, 'Big AB', 'enterprise');
  db.prepare("INSERT INTO ip_pool_accounts (pool, account_id, assigned_at) VALUES ('ip9', ?, '2027-01-01T00:00:00Z')").run(account.id);
  assert.deepEqual(poolsFor(db, pooled, account.id), []);
  assert.equal(reserve(db, pooled, 10, false, new Date('2027-01-01T10:00:00Z'), account.id), undefined);
  assert.deepEqual(poolsFor(db, pooled, 'acc_other'), ['ip1', 'ip2'], 'ip9 is not one of them; the shared pools stay');
  const s = warmupStatus(db, pooled, new Date('2027-01-01T10:00:00Z')) as { unconfigured_dedicated_pools: unknown[] };
  assert.deepEqual(s.unconfigured_dedicated_pools, [{ pool: 'ip9', account_id: account.id }]);
});
