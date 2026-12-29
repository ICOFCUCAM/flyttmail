// IP warm-up on the new stack (WP 1.5; WP 5.4 part), ported from prototype/test/warmup.test.ts: daily limits per
// sending IP pool and mailbox provider on PostgreSQL, the delivery worker honouring them (pool header for the own
// MTA, overflow to a fallback relay, waiting for the next day), dedicated IPs, and the operator routes.
// Warm-up rows are platform-wide, so every test uses its own days and pool names. A day's limit grows from the most
// recent earlier day of its pool, so the tests on the single pool 'own' that need a fresh start use days before all
// the others (2028, 2029).
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { dkimVerify } from 'mailauth/lib/dkim/verify.js';
import { LocalContentStore } from '@flyttmail/content-store';
import { promoteRetries } from '@flyttmail/scheduler';
import { deliverMessage, smtpRelay, type AttemptResult, type DeliveryDeps, type Envelope, type Transport } from '@flyttmail/delivery-worker';
import { scriptedServer } from '@flyttmail/delivery-worker/testing';
import { mailBrand } from '@flyttmail/shared-security';
import { classifyDomains, loadWarmupSettings, reserve, settle, warmupStatus, type MxResolver, type WarmupSettings } from '@flyttmail/warmup';
import { skip, startApi, type Api } from './helpers.ts';

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const single = loadWarmupSettings({ WARMUP_TRANSPORTS: 'smtp' });
const pooled = (pools: string, extra: NodeJS.ProcessEnv = {}) =>
  loadWarmupSettings({ WARMUP_TRANSPORTS: 'smtp', WARMUP_IP_POOLS: pools, WARMUP_SCHEDULE: '100', WARMUP_TARGET_DAILY: '1000', WARMUP_GROUPS: 'none', ...extra });
const at = (day: string, time = '10:00:00') => new Date(`${day}T${time}Z`);
const addrs = (n: number, tag: string, domain = 'example.org') => Array.from({ length: n }, (_, i) => `${tag}${i}@${domain}`);

/** A transport that answers per recipient as the test says, and keeps what it was given. */
function stub(name: string, outcome: (email: string) => 'accepted' | 'bounced' | 'deferred' = () => 'accepted') {
  const calls: { raw: Buffer; envelope: Envelope }[] = [];
  const t: Transport & { calls: typeof calls } = {
    name,
    calls,
    async send(raw, envelope): Promise<AttemptResult> {
      calls.push({ raw, envelope });
      return { outcome: 'answered', stage: 'final_reply', recipients: envelope.to.map((email) => ({ email, outcome: outcome(email), response: '250 ok' })), response: '250 ok', code: '250', providerMessageId: null };
    },
  };
  return t;
}
const poolHeader = (raw: Buffer) => /^X-Flyttmail-Pool: (\S+)\r\n/.exec(raw.toString('latin1'))?.[1];

describe('FlyttMail IP warm-up and dedicated IPs (WP 1.5, WP 5.4 part)', { skip }, () => {
  let api: Api;
  const API_POOLS = pooled('d1,d2,d3');
  before(async () => {
    api = await startApi({ warmup: API_POOLS });
  });
  after(async () => {
    await api?.close();
  });

  const sql = (text: string, params: unknown[] = []) => api.harness.service.query(text, params);
  const deps = (transports: Transport[], settings: WarmupSettings, now: Date, resolver?: MxResolver): DeliveryDeps => ({
    pool: api.harness.service,
    store: new LocalContentStore(api.contentDir),
    secrets: { field: async () => KEY },
    transports,
    random: () => 0.5,
    warmup: { settings, now: () => now, resolver, holdJitterMs: () => 0 },
  });
  async function sender(plan = 'business', name = 'Acme') {
    const o = await api.org(plan, name);
    await sql(
      `INSERT INTO flyttmail.domains (organization_id, domain_name, verification_status, dkim_selector, dkim_public_key, dkim_private_key_ref, verified_at)
       VALUES ($1, 'acme.example', 'verified', 'fm1', 'MIIB-test', 'secret://test/dkim', now())`,
      [o.id],
    );
    return o;
  }
  async function send(token: string, to: string[], extra: Record<string, unknown> = {}) {
    const r = await api.call('POST', '/v1/emails', { token, body: { from: 'hello@acme.example', to, subject: 'Hi', text: 'Hi', ...extra } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    return r.body.id as string;
  }
  const job = (o: { id: string }, id: string) => ({ organization_id: o.id, message_id: id });
  const status = async (id: string) => (await sql('SELECT message_status, ip_pool FROM flyttmail.messages WHERE id = $1', [id])).rows[0];
  const used = async (pool: string, day: string, group = 'all') =>
    (await sql('SELECT used, broadcast_used, cap FROM flyttmail.warmup_days WHERE pool = $1 AND mailbox_group = $2 AND day = $3', [pool, group, day])).rows[0];

  // --- The limits (packages/warmup on PostgreSQL) ----------------------------------------------------------------

  test('reserve/settle: the daily limit, the broadcast share, and release of unused room', async () => {
    const org = randomUUID();
    const db = api.harness.service;
    const d1 = at('2030-01-01');
    assert.ok(await reserve(db, single, { other: 150 }, false, d1, org));
    assert.equal(await reserve(db, single, { other: 51 }, false, d1, org), undefined, '150 + 51 > 200');
    const r = (await reserve(db, single, { other: 50 }, false, d1, org))!;
    await settle(db, r, { other: 20 }); // only 20 accepted: 30 come back
    assert.ok(await reserve(db, single, { other: 30 }, false, d1, org));
    assert.equal(await reserve(db, single, { other: 1 }, false, d1, org), undefined);
    // Next day: yesterday was fully used and clean → 200 again (step 1); marketing at most half.
    const d2 = at('2030-01-02', '00:05:00');
    assert.ok(await reserve(db, single, { other: 100 }, true, d2, org));
    assert.equal(await reserve(db, single, { other: 1 }, true, d2, org), undefined, 'broadcast share used up');
    assert.ok(await reserve(db, single, { other: 100 }, false, d2, org), 'transactional mail still fits');
    const s = (await warmupStatus(db, single, d2)) as { today: { limit: number; used: number; broadcast_used: number; reason: string }; history: unknown[] };
    assert.deepEqual([s.today.limit, s.today.used, s.today.broadcast_used, s.history.length], [200, 200, 100, 2]);
    assert.match(s.today.reason, /^grew: 2030-01-01 used 200 of 200/);
  });

  test('reserve under concurrency: 30 simultaneous reservations of 10 against a limit of 200 → exactly 20', async () => {
    const results = await Promise.all(Array.from({ length: 30 }, () => reserve(api.harness.service, single, { other: 10 }, false, at('2029-02-01'), randomUUID())));
    assert.equal(results.filter(Boolean).length, 20);
    assert.equal((await used('own', '2029-02-01')).used, 200);
  });

  test('per-provider limits: each group gets groupShare of the schedule; an email must fit all its groups', async () => {
    const db = api.harness.service;
    const org = randomUUID();
    const d = at('2028-03-01');
    // Total 200, Gmail/Microsoft/Yahoo 100 each on day 1.
    assert.ok(await reserve(db, single, { gmail: 50 }, false, d, org));
    assert.ok(await reserve(db, single, { gmail: 50 }, false, d, org));
    assert.equal(await reserve(db, single, { gmail: 1 }, false, d, org), undefined, 'Gmail full at 100');
    assert.equal(await reserve(db, single, { gmail: 1, other: 1 }, false, d, org), undefined, 'all or nothing');
    const r = (await reserve(db, single, { microsoft: 50, other: 49 }, false, d, org))!;
    assert.ok(r, 'other groups still flow');
    assert.equal(await reserve(db, single, { other: 2 }, false, d, org), undefined, 'total 200 reached (100 + 99 + 2)');
    await settle(db, r, { microsoft: 10, other: 49 });
    assert.deepEqual([(await used('own', '2028-03-01', 'microsoft')).used, (await used('own', '2028-03-01')).used], [10, 159], 'released per group and in the total');
  });

  test('IP pools: each IP has its own limit; mail goes to the pool with the most room left; one email is never split', async () => {
    const db = api.harness.service;
    const w = pooled('a1,a2');
    const org = randomUUID();
    const d = at('2030-04-01');
    assert.equal((await reserve(db, w, { other: 50 }, false, d, org))!.pool, 'a1');
    assert.equal((await reserve(db, w, { other: 50 }, false, d, org))!.pool, 'a2', 'a1 is half used, a2 empty');
    const r = (await reserve(db, w, { other: 40 }, false, d, org))!;
    assert.equal(r.pool, 'a1', 'a tie goes to the first pool');
    await settle(db, r, { other: 10 }); // 30 come back to a1, not a2
    assert.equal((await reserve(db, w, { other: 45 }, false, d, org))!.pool, 'a2');
    assert.equal((await reserve(db, w, { other: 40 }, false, d, org))!.pool, 'a1', 'a1 has 40 left after the release');
    assert.equal(await reserve(db, w, { other: 6 }, false, d, org), undefined, 'no pool has 6 left (0 and 5)');
    const s = (await warmupStatus(db, w, d)) as { today: { limit: number; used: number }; ip_pools: Record<string, { today: { used: number } }> };
    assert.deepEqual([s.ip_pools.a1.today.used, s.ip_pools.a2.today.used, s.today.limit, s.today.used], [100, 95, 200, 195]);
  });

  test('IP pools: each IP is judged on its own bounces (sent through the worker); a new IP starts at the first step', async () => {
    const w = pooled('h1,h2');
    const o = await sender();
    const d1 = at('2030-05-01');
    const ids: string[] = [];
    for (const tag of ['a', 'b', 'c', 'd']) {
      const id = await send(o.token, addrs(50, tag));
      assert.equal(await deliverMessage(deps([stub('smtp')], w, d1), job(o, id)), 'sent');
      ids.push(id);
    }
    assert.deepEqual(await Promise.all(ids.map(async (id) => (await status(id)).ip_pool)), ['h1', 'h2', 'h1', 'h2']);
    // Four later bounces for h1's mail (4% of 100: held), none for h2. As the inbound worker records them.
    const h1 = (await sql("SELECT id, message_id FROM flyttmail.recipients WHERE message_id = ANY($1) ORDER BY email LIMIT 4", [[ids[0], ids[2]]])).rows;
    for (const r of h1) {
      await sql("INSERT INTO flyttmail.email_events (organization_id, message_id, recipient_id, type, data, occurred_at) VALUES ($1, $2, $3, 'bounced', '{\"type\":\"hard\"}', '2030-05-01T15:00:00Z')", [o.id, r.message_id, r.id]);
    }
    // Soft bounces (3% for h2) and a bounce on the next day do not count.
    for (let i = 0; i < 3; i++) await sql("INSERT INTO flyttmail.email_events (organization_id, message_id, type, data, occurred_at) VALUES ($1, $2, 'bounced', '{\"type\":\"soft\"}', '2030-05-01T16:00:00Z')", [o.id, ids[1]]);
    await sql("INSERT INTO flyttmail.email_events (organization_id, message_id, type, data, occurred_at) VALUES ($1, $2, 'bounced', '{\"type\":\"hard\"}', '2030-05-02T00:30:00Z')", [o.id, ids[1]]);
    const d2 = at('2030-05-02', '08:00:00');
    const s = (await warmupStatus(api.harness.service, w, d2)) as { ip_pools: Record<string, { today: { limit: number; reason: string } }> };
    assert.equal(s.ip_pools.h1.today.limit, 100);
    assert.match(s.ip_pools.h1.today.reason, /^held: 2030-05-01 hard bounces 4%/);
    assert.equal(s.ip_pools.h2.today.limit, 150);
    assert.match(s.ip_pools.h2.today.reason, /^grew/);
    const three = pooled('h1,h2,h3');
    const s3 = (await warmupStatus(api.harness.service, three, d2)) as { ip_pools: Record<string, { today: { limit: number; reason: string } }> };
    assert.deepEqual([s3.ip_pools.h3.today.limit, s3.ip_pools.h3.today.reason], [100, 'start of warm-up']);
  });

  test('per-provider health: a group is judged on bounces of its own recipients only', async () => {
    const w = loadWarmupSettings({ WARMUP_TRANSPORTS: 'smtp', WARMUP_IP_POOLS: 'g1', WARMUP_SCHEDULE: '200', WARMUP_TARGET_DAILY: '2000', WARMUP_GROUPS: 'gmail,microsoft' });
    const o = await sender();
    const d1 = at('2030-06-01');
    const gm = await send(o.token, addrs(50, 'g', 'gmail.com'));
    const gm2 = await send(o.token, addrs(50, 'h', 'gmail.com'));
    const ms = await send(o.token, addrs(50, 'm', 'outlook.com'));
    const ms2 = await send(o.token, addrs(50, 'n', 'outlook.com'));
    for (const id of [gm, gm2, ms, ms2]) assert.equal(await deliverMessage(deps([stub('smtp')], w, d1), job(o, id)), 'sent');
    // 3 hard bounces at Gmail (3% of the total's 200, but 3% of Gmail's 100): Gmail holds, Microsoft grows.
    const g = (await sql('SELECT id FROM flyttmail.recipients WHERE message_id = $1 ORDER BY email LIMIT 3', [gm])).rows;
    for (const r of g) await sql("INSERT INTO flyttmail.email_events (organization_id, message_id, recipient_id, type, data, occurred_at) VALUES ($1, $2, $3, 'bounced', '{\"type\":\"hard\"}', '2030-06-01T12:00:00Z')", [o.id, gm, r.id]);
    // A complaint with the recipient redacted counts toward the total only.
    await sql("INSERT INTO flyttmail.email_events (organization_id, message_id, type, data, occurred_at) VALUES ($1, $2, 'complained', '{}', '2030-06-01T12:00:00Z')", [o.id, ms]);
    const s = (await warmupStatus(api.harness.service, w, at('2030-06-02'))) as { ip_pools: Record<string, { today: { reason: string }; groups: Record<string, { reason: string; history: { complaints: number; hardBounces: number }[] }> }> };
    const p = s.ip_pools.g1;
    assert.match(p.groups.gmail.reason, /^held: .*hard bounces 3%/);
    assert.match(p.groups.microsoft.reason, /^grew/);
    assert.match(p.today.reason, /^halved: .*hard bounces 1\.5%, complaints 0\.5%/, 'total: 3/200 bounces, 1/200 complaints (0.5% > 0.25%)');
    assert.deepEqual([p.groups.microsoft.history[1].complaints, p.groups.gmail.history[1].hardBounces], [0, 3]);
  });

  test('mailbox providers: business domains by MX, cached for 7 days; a failed lookup is "other" and not cached', async () => {
    const mx: Record<string, string> = { 'workspace.test': 'aspmx.l.google.com', 'm365.test': 'm365-test.mail.protection.outlook.com' };
    let lookups = 0;
    const resolver: MxResolver = {
      async resolveMx(d) {
        lookups++;
        if (!mx[d]) throw Object.assign(new Error('ENODATA'), { code: 'ENODATA' });
        return [{ exchange: mx[d], priority: 10 }];
      },
    };
    const db = api.harness.service;
    const m = await classifyDomains(db, ['workspace.test', 'M365.test', 'gmail.com', 'nomx.test'], resolver);
    assert.deepEqual(Object.fromEntries(m), { 'workspace.test': 'gmail', 'm365.test': 'microsoft', 'gmail.com': 'gmail', 'nomx.test': 'other' });
    assert.equal(lookups, 3, 'no lookup for gmail.com');
    await classifyDomains(db, ['workspace.test', 'm365.test'], resolver);
    assert.equal(lookups, 3, 'second time from the cache');
    await classifyDomains(db, ['nomx.test'], resolver);
    assert.equal(lookups, 4, 'a failure is not cached');
    await sql("UPDATE flyttmail.mailbox_providers SET checked_at = now() - interval '8 days' WHERE domain = 'workspace.test'");
    await classifyDomains(db, ['workspace.test'], resolver);
    assert.equal(lookups, 5, 'stale after 7 days');
  });

  // --- The delivery worker -----------------------------------------------------------------------------------------

  test('worker: the own MTA is told the IP pool (unsigned header, DKIM still passes); the message and attempt record it', async () => {
    const w = pooled('p1,p2');
    const o = await sender();
    const server = await scriptedServer({});
    try {
      const mta = smtpRelay({ host: '127.0.0.1', port: server.port, secure: false, requireTls: false, heloHostname: 'worker.test', dsn: false });
      const id = await send(o.token, ['ada@example.org']);
      assert.equal(await deliverMessage(deps([mta], w, at('2030-07-01')), job(o, id)), 'sent');
      const body = server.received[0].body;
      assert.match(body, /^X-Flyttmail-Pool: p1\r\n/);
      const txt = `v=DKIM1; k=rsa; p=${createPublicKey(KEY).export({ type: 'spki', format: 'der' }).toString('base64')}`;
      const res = await dkimVerify(Buffer.from(`${body}\r\n`, 'latin1'), {
        resolver: async (name: string, type: string) => {
          if (type === 'TXT' && name === 'fm1._domainkey.acme.example') return [[txt]];
          throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
        },
      });
      assert.deepEqual(res.results.map((r: { status: { result: string } }) => r.status.result), ['pass']);
      assert.equal((await status(id)).ip_pool, 'p1');
      const a = (await sql('SELECT routing_decision FROM flyttmail.delivery_attempts WHERE message_id = $1', [id])).rows[0].routing_decision;
      assert.equal(a.ip_pool, 'p1');
      assert.equal((await used('p1', '2030-07-01')).used, 1);
    } finally {
      await server.close();
    }
  });

  test('worker: one IP (no pools): no pool header; the limit is the single pool "own"', async () => {
    const o = await sender();
    const t = stub('smtp');
    const id = await send(o.token, ['ada@example.org']);
    assert.equal(await deliverMessage(deps([t], single, at('2030-07-02')), job(o, id)), 'sent');
    assert.equal(poolHeader(t.calls[0].raw), undefined);
    assert.equal((await status(id)).ip_pool, 'own');
  });

  test('white label: HEADER_PREFIX renames the pool and id headers and the Feedback-ID sender; FlyttMail\'s names are gone', async () => {
    const w = pooled('o1');
    const o = await sender();
    const own = stub('smtp');
    const id = await send(o.token, addrs(1, 'w'));
    const brand = mailBrand('Acmemail');
    assert.equal(await deliverMessage({ ...deps([own], w, at('2030-07-05')), brand }, job(o, id)), 'sent');
    const raw = own.calls[0].raw.toString('latin1');
    assert.match(raw, /^X-Acmemail-Pool: o1\r\n/);
    assert.match(raw, new RegExp(`^X-Acmemail-Id: ${id}\\r$`, 'mi'));
    assert.match(raw, /^Feedback-ID: tx:[0-9a-f-]+:acmemail\r$/m);
    assert.doesNotMatch(raw, /flyttmail/i);
  });

  test('worker: over the limit, mail overflows to a fallback relay (no pool header there, nothing counted)', async () => {
    const w = pooled('o1');
    const o = await sender();
    const d = at('2030-07-03');
    const own = stub('smtp');
    const relay = stub('relay');
    for (const tag of ['a', 'b']) assert.equal(await deliverMessage(deps([own, relay], w, d), job(o, await send(o.token, addrs(50, tag)))), 'sent');
    const id = await send(o.token, addrs(50, 'c'));
    assert.equal(await deliverMessage(deps([own, relay], w, d), job(o, id)), 'sent');
    assert.deepEqual([own.calls.length, relay.calls.length], [2, 1]);
    assert.equal(poolHeader(relay.calls[0].raw), undefined, 'the third party never sees the pool');
    assert.equal(poolHeader(own.calls[0].raw), 'o1');
    assert.equal((await status(id)).ip_pool, null);
    assert.equal((await used('o1', '2030-07-03')).used, 100);
    const a = (await sql('SELECT routing_decision FROM flyttmail.delivery_attempts WHERE message_id = $1', [id])).rows[0].routing_decision;
    assert.deepEqual([a.transport, a.chain, a.ip_pool], ['relay', ['relay'], undefined]);
  });

  test('worker: own MTA unavailable → the relay takes the mail without the pool header, and the room is given back', async () => {
    const w = pooled('f1');
    const o = await sender();
    const down: Transport = { name: 'smtp', send: async () => ({ outcome: 'unavailable', stage: 'connect', response: 'ECONNREFUSED', code: 'ECONNECTION' }) };
    const relay = stub('relay');
    const id = await send(o.token, addrs(5, 'a'));
    assert.equal(await deliverMessage(deps([down, relay], w, at('2030-07-10')), job(o, id)), 'sent');
    assert.equal(poolHeader(relay.calls[0].raw), undefined);
    assert.equal((await used('f1', '2030-07-10')).used, 0);
    assert.equal((await status(id)).ip_pool, null);
    const a = (await sql("SELECT routing_decision FROM flyttmail.delivery_attempts WHERE message_id = $1 ORDER BY (routing_decision->>'position')::int", [id])).rows.map((r) => r.routing_decision);
    assert.deepEqual(a.map((x) => [x.transport, x.ip_pool ?? null]), [['smtp', 'f1'], ['relay', null]]);
  });

  test('worker: over the limit with no fallback, mail waits for the next UTC day: not an attempt; then it goes', async () => {
    const w = pooled('w1');
    const o = await sender();
    const d = at('2030-07-04');
    const own = stub('smtp');
    for (const tag of ['a', 'b']) await deliverMessage(deps([own], w, d), job(o, await send(o.token, addrs(50, tag))));
    const id = await send(o.token, addrs(10, 'c'));
    assert.equal(await deliverMessage(deps([own], w, d), job(o, id)), 'warmup_hold');
    assert.equal(own.calls.length, 2);
    assert.equal((await status(id)).message_status, 'deferred');
    assert.equal(Number((await sql('SELECT count(*) FROM flyttmail.delivery_attempts WHERE message_id = $1', [id])).rows[0].count), 0, 'not a delivery attempt');
    const retry = (await sql('SELECT run_at, attempt FROM flyttmail.retry_jobs WHERE ref_id = $1', [id])).rows[0];
    assert.equal(retry.run_at.toISOString(), '2030-07-05T00:00:00.000Z');
    const ev = (await sql("SELECT data FROM flyttmail.email_events WHERE message_id = $1 AND type = 'deferred'", [id])).rows;
    assert.equal(ev.length, 10);
    assert.deepEqual([ev[0].data.reason, ev[0].data.next_attempt_at], ['warmup_daily_limit', '2030-07-05T00:00:00.000Z']);
    // The customer sees email.delivery_delayed.
    const timeline = await api.call('GET', `/v1/emails/${id}/events`, { token: o.token });
    api.conforms('listEmailEvents', 200, timeline.body);
    assert.ok(timeline.body.data.some((e: { type: string }) => e.type === 'email.delivery_delayed'));
    // Not before its time, then the next day.
    assert.equal(await deliverMessage(deps([own], w, d), job(o, id)), 'not_claimable');
    await sql("UPDATE flyttmail.retry_jobs SET run_at = now() - interval '1 second' WHERE ref_id = $1", [id]);
    assert.equal(await promoteRetries(api.harness.service), 1);
    assert.equal(await deliverMessage(deps([own], w, at('2030-07-05', '00:01:00')), job(o, id)), 'sent');
    assert.equal(Number((await sql('SELECT min(attempt_number) FROM flyttmail.delivery_attempts WHERE message_id = $1', [id])).rows[0].min), 1, 'the first real attempt is attempt 1');
  });

  test('worker: only recipients the own MTA accepted count toward the limit', async () => {
    const o = await sender();
    const d = at('2030-07-06');
    const t = stub('smtp', (e) => (e.startsWith('a1') ? 'bounced' : e.startsWith('a2') ? 'deferred' : 'accepted'));
    const id = await send(o.token, addrs(30, 'a'));
    assert.equal(await deliverMessage(deps([t], single, d), job(o, id)), 'deferred');
    // a1, a10–a19 bounce (11), a2, a20–a29 defer (11): 8 accepted.
    assert.equal((await used('own', '2030-07-06')).used, 8);
  });

  test('worker: marketing mail counts against the broadcast share; transactional mail still goes', async () => {
    const w = pooled('m1');
    const o = await sender();
    const d = at('2030-07-07');
    const own = stub('smtp');
    assert.equal(await deliverMessage(deps([own], w, d), job(o, await send(o.token, addrs(50, 'a'), { stream: 'marketing' }))), 'sent');
    assert.equal(await deliverMessage(deps([own], w, d), job(o, await send(o.token, addrs(1, 'b'), { stream: 'marketing' }))), 'warmup_hold', 'half of 100 used by marketing');
    assert.equal(await deliverMessage(deps([own], w, d), job(o, await send(o.token, addrs(49, 'c')))), 'sent');
    assert.deepEqual(await used('m1', '2030-07-07'), { used: 99, broadcast_used: 50, cap: 100 });
  });

  test('worker: Gmail recipients wait when the Gmail limit is full; mail to others still goes', async () => {
    const o = await sender();
    const d = at('2030-07-08');
    const own = stub('smtp');
    for (const tag of ['a', 'b']) assert.equal(await deliverMessage(deps([own], single, d), job(o, await send(o.token, addrs(50, tag, 'gmail.com')))), 'sent');
    const gm = await send(o.token, addrs(1, 'c', 'gmail.com'));
    assert.equal(await deliverMessage(deps([own], single, d), job(o, gm)), 'warmup_hold');
    assert.equal(await deliverMessage(deps([own], single, d), job(o, await send(o.token, addrs(50, 'd')))), 'sent');
    assert.deepEqual([(await used('own', '2030-07-08', 'gmail')).used, (await used('own', '2030-07-08')).used], [100, 150]);
  });

  test('worker: a business domain on Google Workspace counts as Gmail (by its MX record)', async () => {
    const o = await sender();
    const d = at('2030-07-09');
    const resolver: MxResolver = { resolveMx: async (dom) => [{ exchange: dom === 'corp.test' ? 'aspmx.l.google.com' : 'mx.other.test', priority: 10 }] };
    assert.equal(await deliverMessage(deps([stub('smtp')], single, d, resolver), job(o, await send(o.token, addrs(20, 'a', 'corp.test')))), 'sent');
    assert.equal((await used('own', '2030-07-09', 'gmail')).used, 20);
  });

  // --- Dedicated IPs and the operator routes --------------------------------------------------------------------------

  test('dedicated IPs: an organization sends only from its own pools, everyone else only from the shared ones', async () => {
    const big = await sender('enterprise', 'Big AB');
    const other = await sender('business', 'Other AB');
    const r = await api.admin('PUT', '/admin/ip-pools/d2', { organization_id: big.id });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { pool: 'd2', dedicated_to: big.id });
    const d = at('2030-08-01');
    const own = stub('smtp');
    const pools: string[] = [];
    // Everyone else first: with d2 empty it would have the most room, but it is not theirs.
    for (const tag of ['x', 'y']) {
      await deliverMessage(deps([own], API_POOLS, d), job(other, await send(other.token, addrs(40, tag))));
      pools.push(poolHeader(own.calls.at(-1)!.raw)!);
    }
    for (const tag of ['a', 'b']) {
      await deliverMessage(deps([own], API_POOLS, d), job(big, await send(big.token, addrs(40, tag))));
      pools.push(poolHeader(own.calls.at(-1)!.raw)!);
    }
    assert.deepEqual(pools, ['d1', 'd3', 'd2', 'd2'], 'everyone else never d2; the dedicated organization only d2, even with room on d1 and d3');
    // d2 is full (80 of 100): the dedicated organization's next 40 wait rather than use a shared IP.
    const held = await send(big.token, addrs(40, 'c'));
    assert.equal(await deliverMessage(deps([own], API_POOLS, d), job(big, held)), 'warmup_hold');

    const s = await api.admin('GET', '/admin/warmup');
    assert.equal(s.status, 200);
    assert.deepEqual([s.body.ip_pools.d2.dedicated_to, s.body.ip_pools.d1.dedicated_to], [big.id, null]);
    const list = await api.admin('GET', '/admin/ip-pools');
    assert.deepEqual(list.body.data.map((p: { pool: string; organization_name: string | null }) => [p.pool, p.organization_name]), [['d1', null], ['d2', 'Big AB'], ['d3', null]]);
    assert.equal((await api.admin('DELETE', '/admin/ip-pools/d2')).status, 200);
  });

  test('dedicated IPs: a dedicated pool dropped from WARMUP_IP_POOLS holds that organization\'s mail, never falls back to shared', async () => {
    const big = await sender('enterprise', 'Gone AB');
    await sql("INSERT INTO flyttmail.dedicated_ip_pools (pool, organization_id) VALUES ('d9', $1)", [big.id]);
    const own = stub('smtp');
    assert.equal(await deliverMessage(deps([own], API_POOLS, at('2030-08-02')), job(big, await send(big.token, ['ada@example.org']))), 'warmup_hold');
    assert.equal(own.calls.length, 0);
    const s = await api.admin('GET', '/admin/warmup');
    assert.deepEqual(s.body.unconfigured_dedicated_pools, [{ pool: 'd9', organization_id: big.id }]);
    await sql("DELETE FROM flyttmail.dedicated_ip_pools WHERE pool = 'd9'");
  });

  test('dedicated IPs: the operator rules', async () => {
    const big = await sender('enterprise', 'Rules AB');
    const big2 = await sender('enterprise', 'Rival AB');
    const small = await sender('business', 'Small AB');
    const reason = (r: { body: any }) => r.body.error?.details?.[0]?.reason_code;
    assert.equal((await api.call('PUT', '/admin/ip-pools/d1', { body: { organization_id: big.id } })).status, 401);
    assert.equal((await api.admin('PUT', '/admin/ip-pools/d9', { organization_id: big.id })).status, 404, 'not in WARMUP_IP_POOLS');
    assert.equal((await api.admin('PUT', '/admin/ip-pools/d1', { organization_id: 'nope' })).status, 422);
    assert.equal((await api.admin('PUT', '/admin/ip-pools/d1', { organization_id: randomUUID() })).status, 404);
    const noPlan = await api.admin('PUT', '/admin/ip-pools/d1', { organization_id: small.id });
    assert.deepEqual([noPlan.status, reason(noPlan)], [403, 'plan_feature']);
    assert.equal((await api.admin('PUT', '/admin/ip-pools/d1', { organization_id: big.id })).status, 200);
    assert.equal((await api.admin('PUT', '/admin/ip-pools/d1', { organization_id: big.id })).status, 200, 'again: no change');
    const taken = await api.admin('PUT', '/admin/ip-pools/d1', { organization_id: big2.id });
    assert.deepEqual([taken.status, reason(taken)], [409, 'pool_taken']);
    assert.equal((await api.admin('PUT', '/admin/ip-pools/d2', { organization_id: big2.id })).status, 200);
    const last = await api.admin('PUT', '/admin/ip-pools/d3', { organization_id: big2.id });
    assert.deepEqual([last.status, reason(last)], [409, 'last_shared_pool']);
    const downgrade = await api.admin('PATCH', `/admin/organizations/${big.id}`, { plan: 'business' });
    assert.deepEqual([downgrade.status, reason(downgrade)], [409, 'dedicated_ip_assigned']);
    assert.equal((await api.admin('DELETE', '/admin/ip-pools/d1')).status, 200);
    assert.equal((await api.admin('DELETE', '/admin/ip-pools/d1')).status, 404);
    assert.equal((await api.admin('PATCH', `/admin/organizations/${big.id}`, { plan: 'business' })).status, 200);
    assert.equal((await api.admin('DELETE', '/admin/ip-pools/d2')).status, 200);
    const events = (await sql("SELECT type FROM flyttmail.security_events WHERE organization_id = $1 AND type LIKE 'organization.dedicated_ip%' ORDER BY created_at", [big.id])).rows.map((e) => e.type);
    assert.deepEqual(events, ['organization.dedicated_ip_assigned', 'organization.dedicated_ip_released']);
    // A tenant cannot see another tenant's dedicated pools (forced RLS) and has no grant at all.
    await assert.rejects(api.harness.app.query('SELECT * FROM flyttmail.dedicated_ip_pools'), /permission denied/);
    await assert.rejects(api.harness.app.query('SELECT * FROM flyttmail.warmup_days'), /permission denied/);
  });

  test('operator routes with one IP or warm-up off', async () => {
    const one = await startApi({ warmup: single });
    try {
      const o = await one.org('enterprise');
      const r = await one.admin('PUT', '/admin/ip-pools/own', { organization_id: o.id });
      assert.deepEqual([r.status, r.body.error.details[0].reason_code], [409, 'ip_pools_off']);
      const s = await one.admin('GET', '/admin/warmup');
      assert.deepEqual([s.body.enabled, s.body.today.limit, Object.keys(s.body.groups)], [true, 200, ['gmail', 'microsoft', 'yahoo']]);
    } finally {
      await one.close();
    }
    const off = await startApi();
    try {
      assert.deepEqual((await off.admin('GET', '/admin/warmup')).body, { enabled: false });
    } finally {
      await off.close();
    }
  });
});
