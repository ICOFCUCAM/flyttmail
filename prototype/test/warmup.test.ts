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
  const t = await setup({ providers: [own], config: { warmup: { ...w, schedule: [50], targetDaily: 50 } } });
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
  const t = await setup({ providers: [own, relay], config: { warmup: { ...w, schedule: [50], targetDaily: 50 } } });
  await t.verifiedDomain();
  for (const tag of ['a', 'b', 'c']) await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: recipients(25, tag), subject: 's', text: 't' });
  await t.work();
  assert.deepEqual([own.got, relay.got], [50, 25]);
});

test('worker: only recipients the own MTA accepted count toward the limit', async () => {
  const rejecting: Provider = { name: 'smtp', deliver: async (m) => ({ provider: 'smtp', final: false, messageId: 'q', results: m.envelope.to.map((r, i) => ({ recipient: r, outcome: i < 5 ? ('accepted' as const) : ('bounced' as const), response: '550' })) }) };
  const t = await setup({ providers: [rejecting], config: { warmup: { ...w, schedule: [50], targetDaily: 50 } } });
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
