// IP warm-up: a daily sending limit for FlyttMail's own IPs (infrastructure/mta).
//
// A new IP has no reputation; mailbox providers block or spam-folder one that starts at full volume.
// So the providers in WARMUP_PROVIDERS share one daily limit, counted in recipients, per UTC day.
// Each day's limit is fixed when the day's first email needs it, from the day before:
//   - no history:                                  the first schedule step
//   - hard-bounce or complaint rate above max × severeFactor: halve (never below the first step)
//   - rate above the maximum:                      hold
//   - less than minUsedShare of the limit used:    hold (an idle IP builds no reputation)
//   - otherwise:                                   next schedule step, then × growth, up to targetDaily
// Gmail, Microsoft and Yahoo (WARMUP_GROUPS) each also have their own limit, on a schedule of
// groupShare × the total's, judged on their own bounces and complaints: each provider rates a new
// IP separately, and trouble at one should not slow the others. An email must fit the total and
// every group it has recipients in.
// Each sending IP is its own pool (WARMUP_IP_POOLS) with all of the above to itself, judged only on
// the mail it sent: an email goes to the pool with the most room left, and the MTA sends it from that
// pool's IP. A new IP added later starts at the first step while the others keep their limits.
// A pool can be dedicated to one account (plan feature dedicated_ip, set by an operator in
// ip_pool_accounts): that account sends only from its own pools, and everyone else only from the
// pools no account owns. When a dedicated pool is full, its mail overflows or waits like any other;
// it never spills into the shared pools, so a dedicated sender's reputation stays its own.
// Broadcasts may use only broadcastShare of a day's limit, so transactional mail keeps flowing.
// Mail that does not fit goes to the next provider in the failover chain (a relay, if D-23 keeps
// one) or waits for the next day.
import type { DB } from '../db.ts';
import type { WarmupSettings } from '../config.ts';
import { transaction } from '../db.ts';
import { now } from '../lib/util.ts';
import { cachedGroup, type MailboxGroup } from './mailbox-providers.ts';

/**
 * The pool when WARMUP_IP_POOLS is empty (one IP), and of emails sent before pools were set up.
 * A pool's mailbox groups are '<pool>:<group>', e.g. 'ip1:gmail'.
 */
export const POOL = 'own';
const groupPool = (pool: string, g: string) => `${pool}:${g}`;

/** The IP pools in use: WARMUP_IP_POOLS, or the single pool 'own'. */
export function ipPools(w: WarmupSettings): string[] {
  return w.ipPools.length > 0 ? w.ipPools : [POOL];
}

export interface WarmupDay {
  pool: string;
  day: string;
  step: number;
  cap: number;
  used: number;
  broadcast_used: number;
  reason: string;
  created_at: string;
}

export interface Reservation {
  /** The IP pool the room was reserved in. */
  pool: string;
  day: string;
  count: number;
  broadcast: boolean;
  /** Recipients reserved per separately limited group. */
  groups: Partial<Record<MailboxGroup, number>>;
}

/** Recipients per mailbox group, e.g. { gmail: 2, other: 1 }. */
export type GroupCounts = Partial<Record<MailboxGroup, number>>;

/** Settings for one group's own limit: the total's schedule and target scaled by groupShare. */
export function groupSettings(w: WarmupSettings): WarmupSettings {
  return {
    ...w,
    schedule: w.schedule.map((n) => Math.ceil(n * w.groupShare)),
    targetDaily: Math.ceil(w.targetDaily * w.groupShare),
  };
}

export function utcDay(at: Date = new Date()): string {
  return at.toISOString().slice(0, 10);
}

function nextDay(day: string): string {
  return utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000));
}

/** Start of the next UTC day, plus up to 20 minutes so held mail does not all leave at midnight. */
export function nextDayStart(at: Date = new Date(), jitterMs = Math.floor(Math.random() * 20 * 60_000)): string {
  return new Date(Date.parse(`${nextDay(utcDay(at))}T00:00:00Z`) + jitterMs).toISOString();
}

export interface DayHealth {
  sent: number;
  hardBounces: number;
  complaints: number;
  bounceRate: number;
  complaintRate: number;
}

/** Hard bounces and complaints recorded that day for mail sent through the warm-up providers. */
// With several IP pools, only mail sent from the row's pool counts (emails sent before pools were
// set up belong to 'own'). For a group's row, only events whose recipient is in that group count; a
// complaint whose recipient the provider redacted (Microsoft) counts toward the total only.
export function dayHealth(db: DB, w: WarmupSettings, d: WarmupDay): DayHealth {
  const placeholders = w.providers.map(() => '?').join(',');
  const colon = d.pool.indexOf(':');
  const pool = colon < 0 ? d.pool : d.pool.slice(0, colon);
  const group = colon < 0 ? undefined : d.pool.slice(colon + 1);
  const byPool = w.ipPools.length > 0;
  const rows = db
    .prepare(
      `SELECT ev.type, ev.recipient, ev.data_json FROM email_events ev JOIN emails e ON e.id = ev.email_id
       WHERE ev.created_at >= ? AND ev.created_at < ? AND ev.type IN ('email.bounced','email.complained')
         AND e.provider IN (${placeholders})${byPool ? ` AND COALESCE(e.ip_pool, '${POOL}') = ?` : ''}`,
    )
    .all(`${d.day}T00:00:00`, `${nextDay(d.day)}T00:00:00`, ...w.providers, ...(byPool ? [pool] : [])) as {
    type: string;
    recipient: string | null;
    data_json: string;
  }[];
  let hardBounces = 0;
  let complaints = 0;
  for (const r of rows) {
    if (group && (!r.recipient || cachedGroup(db, r.recipient.slice(r.recipient.lastIndexOf('@') + 1)) !== group)) continue;
    if (r.type === 'email.complained') complaints++;
    else if ((JSON.parse(r.data_json) as { type?: string }).type !== 'soft') hardBounces++;
  }
  const sent = d.used;
  return { sent, hardBounces, complaints, bounceRate: sent ? hardBounces / sent : 0, complaintRate: sent ? complaints / sent : 0 };
}

const pct = (x: number) => `${(x * 100).toFixed(2).replace(/\.?0+$/, '')}%`;

/** The limit for a new day, from the most recent earlier day. Pure, so the rules are testable. */
export function nextLimit(w: WarmupSettings, prev: WarmupDay | undefined, health: DayHealth | undefined): { step: number; cap: number; reason: string } {
  const first = w.schedule[0];
  if (!prev) return { step: 0, cap: Math.min(first, w.targetDaily), reason: 'start of warm-up' };
  const judged = health && health.sent >= w.minSample;
  if (judged && (health.bounceRate > w.maxBounceRate * w.severeFactor || health.complaintRate > w.maxComplaintRate * w.severeFactor)) {
    return {
      step: Math.max(0, prev.step - 1),
      cap: Math.max(first, Math.floor(prev.cap / 2)),
      reason: `halved: ${prev.day} hard bounces ${pct(health.bounceRate)}, complaints ${pct(health.complaintRate)}`,
    };
  }
  if (judged && (health.bounceRate > w.maxBounceRate || health.complaintRate > w.maxComplaintRate)) {
    return { step: prev.step, cap: prev.cap, reason: `held: ${prev.day} hard bounces ${pct(health.bounceRate)}, complaints ${pct(health.complaintRate)}` };
  }
  if (prev.used < prev.cap * w.minUsedShare) {
    return { step: prev.step, cap: prev.cap, reason: `held: ${prev.day} used ${prev.used} of ${prev.cap}` };
  }
  if (prev.cap >= w.targetDaily) return { step: prev.step, cap: w.targetDaily, reason: 'at target' };
  const step = prev.step + 1;
  const cap = Math.min(w.targetDaily, step < w.schedule.length ? Math.max(w.schedule[step], prev.cap) : Math.ceil(prev.cap * w.growth));
  return { step, cap, reason: `grew: ${prev.day} used ${prev.used} of ${prev.cap}, clean` };
}

/** A pool's row for the day, created (with its limit) on first use. Call inside a transaction. */
function ensureDay(db: DB, w: WarmupSettings, day: string, pool = POOL): WarmupDay {
  const existing = db.prepare('SELECT * FROM warmup_days WHERE pool = ? AND day = ?').get(pool, day) as WarmupDay | undefined;
  if (existing) return existing;
  const settings = pool.includes(':') ? groupSettings(w) : w;
  const prev = db.prepare('SELECT * FROM warmup_days WHERE pool = ? AND day < ? ORDER BY day DESC LIMIT 1').get(pool, day) as WarmupDay | undefined;
  const { step, cap, reason } = nextLimit(settings, prev, prev ? dayHealth(db, w, prev) : undefined);
  db.prepare('INSERT INTO warmup_days (pool, day, step, cap, reason, created_at) VALUES (?,?,?,?,?,?)').run(pool, day, step, cap, reason, now());
  return db.prepare('SELECT * FROM warmup_days WHERE pool = ? AND day = ?').get(pool, day) as unknown as WarmupDay;
}

/** Pools dedicated to an account, as assigned (some may no longer be in WARMUP_IP_POOLS). */
export function dedicatedPools(db: DB): Map<string, string> {
  const rows = db.prepare('SELECT pool, account_id FROM ip_pool_accounts').all() as { pool: string; account_id: string }[];
  return new Map(rows.map((r) => [r.pool, r.account_id]));
}

/**
 * The pools an account may send from: its dedicated pools if it has any, otherwise the shared ones.
 * An account whose dedicated pools are all missing from WARMUP_IP_POOLS gets none (its mail waits)
 * rather than falling back to the shared pools.
 */
export function poolsFor(db: DB, w: WarmupSettings, accountId?: string): string[] {
  const all = ipPools(w);
  if (w.ipPools.length === 0) return all; // one IP: nothing can be dedicated
  const owners = dedicatedPools(db);
  const own = [...owners].filter(([, a]) => a === accountId).map(([p]) => p);
  if (own.length > 0) return all.filter((p) => own.includes(p));
  return all.filter((p) => !owners.has(p));
}

/**
 * Reserve room today for an email's recipients, given per mailbox group (a plain number means
 * all "other"), in the IP pool with the most room left that fits. All or nothing within a pool:
 * undefined when no pool has room in its total and in every limited group.
 */
export function reserve(
  db: DB,
  w: WarmupSettings,
  recipients: number | GroupCounts,
  broadcast: boolean,
  at: Date = new Date(),
  accountId?: string,
): Reservation | undefined {
  const byGroup: GroupCounts = typeof recipients === 'number' ? { other: recipients } : recipients;
  const count = Object.values(byGroup).reduce((a, b) => a + (b ?? 0), 0);
  const limited = w.groups.filter((g) => (byGroup[g] ?? 0) > 0);
  const day = utcDay(at);
  const fits = (d: WarmupDay, n: number) =>
    d.used + n <= d.cap && !(broadcast && d.broadcast_used + n > Math.floor(d.cap * w.broadcastShare));
  return transaction(db, () => {
    // Least-used share first (ties in WARMUP_IP_POOLS order), so every IP gets the volume it needs to grow.
    const pools = poolsFor(db, w, accountId)
      .map((pool, i) => ({ pool, i, d: ensureDay(db, w, day, pool) }))
      .sort((a, b) => a.d.used / a.d.cap - b.d.used / b.d.cap || a.i - b.i);
    for (const { pool, d } of pools) {
      if (!fits(d, count)) continue;
      if (!limited.every((g) => fits(ensureDay(db, w, day, groupPool(pool, g)), byGroup[g]!))) continue;
      const add = db.prepare('UPDATE warmup_days SET used = used + ?, broadcast_used = broadcast_used + ? WHERE pool = ? AND day = ?');
      add.run(count, broadcast ? count : 0, pool, day);
      const groups: GroupCounts = {};
      for (const g of limited) {
        add.run(byGroup[g]!, broadcast ? byGroup[g]! : 0, groupPool(pool, g), day);
        groups[g] = byGroup[g]!;
      }
      return { pool, day, count, broadcast, groups };
    }
    return undefined;
  });
}

/**
 * After sending: keep only what the warm-up providers actually accepted, per group (a plain number
 * is allowed when nothing was reserved in a limited group).
 */
export function settle(db: DB, r: Reservation, accepted: number | GroupCounts): void {
  const byGroup: GroupCounts = typeof accepted === 'number' ? {} : accepted;
  if (typeof accepted === 'number' && Object.keys(r.groups).length > 0) throw new Error('settle: give accepted recipients per group');
  const total = typeof accepted === 'number' ? accepted : Object.values(byGroup).reduce((a, b) => a + (b ?? 0), 0);
  const release = db.prepare('UPDATE warmup_days SET used = MAX(0, used - ?), broadcast_used = MAX(0, broadcast_used - ?) WHERE pool = ? AND day = ?');
  transaction(db, () => {
    const back = r.count - Math.min(total, r.count);
    if (back > 0) release.run(back, r.broadcast ? back : 0, r.pool, r.day);
    for (const [g, n] of Object.entries(r.groups)) {
      const gBack = n - Math.min(byGroup[g as MailboxGroup] ?? 0, n);
      if (gBack > 0) release.run(gBack, r.broadcast ? gBack : 0, groupPool(r.pool, g), r.day);
    }
  });
}

/** Today, the mailbox groups and the last 30 days of one IP pool. */
function poolStatus(db: DB, w: WarmupSettings, pool: string, day: string) {
  const today = transaction(db, () => ensureDay(db, w, day, pool));
  const groupDays = transaction(db, () => w.groups.map((g) => ({ g, d: ensureDay(db, w, day, groupPool(pool, g)) })));
  const historyOf = (name: string) =>
    (db.prepare('SELECT * FROM warmup_days WHERE pool = ? ORDER BY day DESC LIMIT 30').all(name) as unknown as WarmupDay[]).map((h) => ({
      day: h.day,
      limit: h.cap,
      used: h.used,
      reason: h.reason,
      ...dayHealth(db, w, h),
    }));
  return {
    today: {
      day: today.day,
      limit: today.cap,
      used: today.used,
      remaining: Math.max(0, today.cap - today.used),
      broadcast_limit: Math.floor(today.cap * w.broadcastShare),
      broadcast_used: today.broadcast_used,
      reason: today.reason,
    },
    groups: Object.fromEntries(
      groupDays.map(({ g, d }) => [g, { limit: d.cap, used: d.used, remaining: Math.max(0, d.cap - d.used), reason: d.reason, history: historyOf(groupPool(pool, g)) }]),
    ),
    history: historyOf(pool),
  };
}

/**
 * For GET /admin/warmup. One IP: today, groups and history at the top level. Several IP pools: each
 * under ip_pools, and today holds the sum over all pools.
 */
export function warmupStatus(db: DB, w: WarmupSettings, at: Date = new Date()) {
  if (w.providers.length === 0) return { enabled: false };
  const day = utcDay(at);
  const base = { enabled: true, providers: w.providers, target_daily: w.targetDaily };
  if (w.ipPools.length === 0) return { ...base, ...poolStatus(db, w, POOL, day) };
  const owners = dedicatedPools(db);
  const pools = Object.fromEntries(w.ipPools.map((p) => [p, { dedicated_to: owners.get(p) ?? null, ...poolStatus(db, w, p, day) }]));
  const sum = (k: 'limit' | 'used' | 'remaining' | 'broadcast_limit' | 'broadcast_used') => Object.values(pools).reduce((a, p) => a + p.today[k], 0);
  return {
    ...base,
    today: { day, limit: sum('limit'), used: sum('used'), remaining: sum('remaining'), broadcast_limit: sum('broadcast_limit'), broadcast_used: sum('broadcast_used') },
    ip_pools: pools,
    // Dedicated to an account but no longer in WARMUP_IP_POOLS: that account's mail waits.
    unconfigured_dedicated_pools: [...owners].filter(([p]) => !w.ipPools.includes(p)).map(([pool, account_id]) => ({ pool, account_id })),
  };
}
