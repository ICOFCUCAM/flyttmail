// The warm-up rules that need no database (ported from prototype/test/warmup.test.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupByMx, groupByName, groupSettings, loadWarmupSettings, nextDayStart, nextLimit, utcDay, type DayHealth, type WarmupDay } from '../src/index.ts';

const w = loadWarmupSettings({ WARMUP_TRANSPORTS: 'smtp' });
const day = (o: Partial<WarmupDay>): WarmupDay => ({ pool: 'own', mailbox_group: 'all', day: '2027-01-01', step: 0, cap: 200, used: 200, broadcast_used: 0, reason: '', ...o });
const health = (sent: number, hardBounces = 0, complaints = 0): DayHealth => ({ sent, hardBounces, complaints, bounceRate: hardBounces / sent, complaintRate: complaints / sent });

test('defaults follow the runbook table: 200,200,500,500,1000,1000,1000 then ×1.5; off unless WARMUP_TRANSPORTS is set', () => {
  assert.deepEqual(w.schedule, [200, 200, 500, 500, 1000, 1000, 1000]);
  assert.equal(w.growth, 1.5);
  assert.deepEqual(w.groups, ['gmail', 'microsoft', 'yahoo']);
  assert.deepEqual(loadWarmupSettings({}).transports, []);
  assert.deepEqual(loadWarmupSettings({ WARMUP_TRANSPORTS: 'none' }).transports, []);
});

test('limit: starts small, grows on clean full days, then ×1.5 up to the target', () => {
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

test('limit: holds when under-used or rates too high, halves when much too high, never below the first step', () => {
  assert.match(nextLimit(w, day({ cap: 1000, used: 300, step: 3 }), health(300)).reason, /^held: .* used 300 of 1000/);
  const bounced = nextLimit(w, day({ cap: 1000, used: 1000, step: 3 }), health(1000, 30));
  assert.deepEqual([bounced.cap, bounced.step], [1000, 3]);
  assert.match(bounced.reason, /hard bounces 3%/);
  assert.equal(nextLimit(w, day({ cap: 1000, used: 1000 }), health(1000, 0, 2)).cap, 1000, 'complaints 0.2% > 0.1%: hold');
  const severe = nextLimit(w, day({ cap: 1000, used: 1000, step: 3 }), health(1000, 60));
  assert.deepEqual([severe.cap, severe.step], [500, 2]);
  assert.equal(nextLimit(w, day({ cap: 200, used: 200 }), health(200, 40)).cap, 200, 'never below the first step');
  assert.ok(nextLimit(w, day({ cap: 200, used: 40 }), health(40, 10)).reason.startsWith('held: 2027-01-01 used'), 'below minSample rates are not judged');
});

test('per-provider limits: each group gets groupShare of the schedule and target', () => {
  const g = groupSettings(w);
  assert.deepEqual(g.schedule, [100, 100, 250, 250, 500, 500, 500]);
  assert.equal(g.targetDaily, 25_000);
});

test('days are UTC; held mail starts the next UTC day, within 20 minutes', () => {
  assert.equal(utcDay(new Date('2027-01-01T23:59:59Z')), '2027-01-01');
  const next = nextDayStart(new Date('2027-01-01T23:59:59Z'));
  assert.ok(next >= new Date('2027-01-02T00:00:00Z') && next < new Date('2027-01-02T00:20:00Z'), next.toISOString());
  assert.equal(nextDayStart(new Date('2027-01-01T08:00:00Z'), 0).toISOString(), '2027-01-02T00:00:00.000Z');
});

test('mailbox providers: consumer domains by name, business domains by MX, suffixes on a label boundary', () => {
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
  assert.equal(groupByMx(['evilgoogle.com']), 'other');
});

test('settings are checked at start-up', () => {
  const bad = (env: NodeJS.ProcessEnv, re: RegExp, known?: string[]) => assert.throws(() => loadWarmupSettings({ WARMUP_TRANSPORTS: 'smtp', ...env }, known), re);
  bad({ WARMUP_SCHEDULE: '200,100' }, /must not decrease/);
  bad({ WARMUP_SCHEDULE: '20,200' }, /start at 50/);
  bad({ WARMUP_SCHEDULE: 'x' }, /positive whole numbers/);
  bad({ WARMUP_GROWTH: '1' }, /WARMUP_GROWTH/);
  bad({ WARMUP_TARGET_DAILY: '500' }, /at least the last/);
  bad({ WARMUP_BROADCAST_SHARE: '2' }, /BROADCAST_SHARE/);
  bad({ WARMUP_GROUPS: 'hotmail' }, /unknown mailbox provider/);
  bad({ WARMUP_GROUP_SHARE: '0.1' }, /× WARMUP_GROUP_SHARE must start at 50/);
  bad({ WARMUP_GROUP_SHARE: '0' }, /GROUP_SHARE must be above 0/);
  bad({ WARMUP_IP_POOLS: 'IP1' }, /not a valid pool name/);
  bad({ WARMUP_IP_POOLS: 'ip1,ip1' }, /named twice/);
  bad({ WARMUP_IP_POOLS: 'ip1', WARMUP_TRANSPORTS: 'relay' }, /needs WARMUP_TRANSPORTS=smtp/);
  bad({ WARMUP_MAX_BOUNCE_RATE: '0' }, /between 0 and 1/);
  bad({ WARMUP_TRANSPORTS: 'smpt' }, /not one of TRANSPORTS/, ['smtp', 'relay']);
  assert.deepEqual(loadWarmupSettings({ WARMUP_TRANSPORTS: 'smtp', WARMUP_IP_POOLS: 'ip1, ip2', WARMUP_GROUPS: 'none' }, ['smtp']).ipPools, ['ip1', 'ip2']);
});
