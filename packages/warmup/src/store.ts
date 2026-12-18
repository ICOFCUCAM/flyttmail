import type pg from 'pg';
import { cachedGroups, domainOf, type Queryable } from './mailbox.ts';
import { nextLimit, utcDay, type DayHealth, type WarmupDay } from './limits.ts';
import { groupSettings, type LimitedGroup, type MailboxGroup, type WarmupSettings } from './settings.ts';

// The warm-up limits on PostgreSQL (ported from prototype/src/services/warmup.ts). Runs as flyttmail_service.
//
// The transports in WARMUP_TRANSPORTS share one daily limit per sending IP pool, counted in recipients, per UTC
// day. Gmail, Microsoft and Yahoo also have their own limit in each pool (groupShare of the total's schedule),
// judged on their own bounces and complaints: each provider rates a new IP separately, and trouble at one should
// not slow the others. An email must fit its pool's total and every group it has recipients in; it is never split.
// An email goes to the pool with the most room left (by share), so every IP gets the volume it needs to grow; a
// new pool starts at the first step while the others keep their limits. A pool can be dedicated to one
// organization: it sends only from its pools, everyone else only from the pools nobody owns, and a full dedicated
// pool never spills into the shared ones. Marketing mail may use only broadcastShare of a day's limit.
//
// Locks: every transaction here takes warmup_days rows in (pool, mailbox_group) order, so two never deadlock.

/** The pool when WARMUP_IP_POOLS is empty: the MTA's single IP. */
export const SINGLE_POOL = 'own';
const ALL = 'all';

export type GroupCounts = Partial<Record<MailboxGroup, number>>;

export interface Reservation {
  pool: string;
  day: string;
  count: number;
  broadcast: boolean;
  /** Recipients reserved per separately limited group. */
  groups: Partial<Record<LimitedGroup, number>>;
}

export function ipPools(w: WarmupSettings): string[] {
  return w.ipPools.length > 0 ? w.ipPools : [SINGLE_POOL];
}

const DAY_COLUMNS = "pool, mailbox_group, to_char(day, 'YYYY-MM-DD') AS day, step, cap, used, broadcast_used, reason";
const dayStart = (param: string) => `(${param}::date::timestamp AT TIME ZONE 'UTC')`;

async function transaction<T>(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await fn(c);
    await c.query('COMMIT');
    return r;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/**
 * Hard bounces and complaints that happened on the row's day for mail sent from its pool. For a group's row, only
 * events whose recipient is in that group count; a complaint with no recipient (redacted) counts toward the total
 * only. `sent` is what the day used.
 */
export async function dayHealth(db: Queryable, d: WarmupDay): Promise<DayHealth> {
  const rows = (
    await db.query<{ type: string; kind: string | null; email: string | null }>(
      `SELECT ev.type, ev.data->>'type' AS kind, r.email
       FROM flyttmail.email_events ev
       JOIN flyttmail.messages m ON m.id = ev.message_id AND m.organization_id = ev.organization_id
       LEFT JOIN flyttmail.recipients r ON r.id = ev.recipient_id AND r.organization_id = ev.organization_id
       WHERE ev.type IN ('bounced', 'complained') AND m.ip_pool = $2
         AND ev.occurred_at >= ${dayStart('$1')} AND ev.occurred_at < ${dayStart('$1')} + interval '1 day'`,
      [d.day, d.pool],
    )
  ).rows;
  const groups = d.mailbox_group === ALL ? undefined : await cachedGroups(db, rows.filter((r) => r.email).map((r) => domainOf(r.email!)));
  let hardBounces = 0;
  let complaints = 0;
  for (const r of rows) {
    if (groups && (!r.email || groups.get(domainOf(r.email)) !== d.mailbox_group)) continue;
    if (r.type === 'complained') complaints++;
    else if (r.kind !== 'soft') hardBounces++;
  }
  const sent = d.used;
  return { sent, hardBounces, complaints, bounceRate: sent ? hardBounces / sent : 0, complaintRate: sent ? complaints / sent : 0 };
}

/** The row for a pool, group and day, created with its limit on first use. */
export async function ensureDay(c: Queryable, w: WarmupSettings, pool: string, group: string, day: string): Promise<WarmupDay> {
  const get = async () => (await c.query<WarmupDay>(`SELECT ${DAY_COLUMNS} FROM flyttmail.warmup_days WHERE pool = $1 AND mailbox_group = $2 AND day = $3`, [pool, group, day])).rows[0];
  const existing = await get();
  if (existing) return existing;
  const prev = (
    await c.query<WarmupDay>(`SELECT ${DAY_COLUMNS} FROM flyttmail.warmup_days WHERE pool = $1 AND mailbox_group = $2 AND day < $3 ORDER BY day DESC LIMIT 1`, [pool, group, day])
  ).rows[0];
  const { step, cap, reason } = nextLimit(group === ALL ? w : groupSettings(w), prev, prev ? await dayHealth(c, prev) : undefined);
  // A concurrent first use inserts the same row: this one waits for it, then keeps it.
  await c.query(
    'INSERT INTO flyttmail.warmup_days (pool, mailbox_group, day, step, cap, reason) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (pool, mailbox_group, day) DO NOTHING',
    [pool, group, day, step, cap, reason],
  );
  return (await get())!;
}

/** Pools dedicated to an organization (some may no longer be in WARMUP_IP_POOLS). */
export async function dedicatedPools(db: Queryable): Promise<Map<string, string>> {
  const rows = (await db.query<{ pool: string; organization_id: string }>('SELECT pool, organization_id FROM flyttmail.dedicated_ip_pools ORDER BY pool')).rows;
  return new Map(rows.map((r) => [r.pool, r.organization_id]));
}

/**
 * The pools an organization may send from: its dedicated pools if it has any, otherwise the shared ones. An
 * organization whose dedicated pools are all missing from WARMUP_IP_POOLS gets none (its mail waits) rather than
 * falling back to the shared pools.
 */
export async function poolsFor(db: Queryable, w: WarmupSettings, organizationId: string): Promise<string[]> {
  const all = ipPools(w);
  if (w.ipPools.length === 0) return all;
  const owners = await dedicatedPools(db);
  const own = [...owners].filter(([, o]) => o === organizationId).map(([p]) => p);
  if (own.length > 0) return all.filter((p) => own.includes(p));
  return all.filter((p) => !owners.has(p));
}

/**
 * Reserve room today for an email's recipients (per mailbox group) in the pool with the most room left that fits
 * its total and every limited group. All or nothing: undefined when no pool fits.
 */
export async function reserve(db: pg.Pool, w: WarmupSettings, byGroup: GroupCounts, broadcast: boolean, at: Date, organizationId: string): Promise<Reservation | undefined> {
  const count = Object.values(byGroup).reduce((a, b) => a + (b ?? 0), 0);
  const limited = w.groups.filter((g) => (byGroup[g] ?? 0) > 0).sort();
  const day = utcDay(at);
  return transaction(db, async (c) => {
    const pools = await poolsFor(c, w, organizationId);
    if (pools.length === 0) return undefined;
    const names = [...pools].sort();
    for (const p of names) for (const g of [ALL, ...limited]) await ensureDay(c, w, p, g, day);
    const rows = (
      await c.query<WarmupDay>(
        `SELECT ${DAY_COLUMNS} FROM flyttmail.warmup_days WHERE day = $1 AND pool = ANY($2) AND mailbox_group = ANY($3) ORDER BY pool, mailbox_group FOR UPDATE`,
        [day, names, [ALL, ...limited]],
      )
    ).rows;
    const row = (p: string, g: string) => rows.find((r) => r.pool === p && r.mailbox_group === g)!;
    const fits = (d: WarmupDay, n: number) => d.used + n <= d.cap && !(broadcast && d.broadcast_used + n > Math.floor(d.cap * w.broadcastShare));
    // Least-used share first (ties in WARMUP_IP_POOLS order).
    const order = pools.map((p, i) => ({ p, i, d: row(p, ALL) })).sort((a, b) => a.d.used / a.d.cap - b.d.used / b.d.cap || a.i - b.i);
    for (const { p, d } of order) {
      if (!fits(d, count)) continue;
      if (!limited.every((g) => fits(row(p, g), byGroup[g]!))) continue;
      const add = (g: string, n: number) =>
        c.query('UPDATE flyttmail.warmup_days SET used = used + $4, broadcast_used = broadcast_used + $5 WHERE pool = $1 AND mailbox_group = $2 AND day = $3', [p, g, day, n, broadcast ? n : 0]);
      await add(ALL, count);
      const groups: Reservation['groups'] = {};
      for (const g of limited) {
        await add(g, byGroup[g]!);
        groups[g] = byGroup[g]!;
      }
      return { pool: p, day, count, broadcast, groups };
    }
    return undefined;
  });
}

/**
 * After the attempt, in the caller's transaction: keep only what the own-IP transport accepted (per group) and give
 * the rest of the reservation back.
 */
export async function settle(c: Queryable, r: Reservation, accepted: GroupCounts): Promise<void> {
  const total = Object.values(accepted).reduce((a, b) => a + (b ?? 0), 0);
  const release = (g: string, n: number) =>
    c.query(
      'UPDATE flyttmail.warmup_days SET used = greatest(0, used - $4), broadcast_used = greatest(0, broadcast_used - $5) WHERE pool = $1 AND mailbox_group = $2 AND day = $3',
      [r.pool, g, r.day, n, r.broadcast ? n : 0],
    );
  const back = r.count - Math.min(total, r.count);
  if (back > 0) await release(ALL, back);
  for (const g of (Object.keys(r.groups) as LimitedGroup[]).sort()) {
    const n = r.groups[g]!;
    const gBack = n - Math.min(accepted[g] ?? 0, n);
    if (gBack > 0) await release(g, gBack);
  }
}

/** Recipients per mailbox group. */
export function countByGroup(recipients: string[], groupOf: Map<string, MailboxGroup>): GroupCounts {
  const out: GroupCounts = {};
  for (const r of recipients) {
    const g = groupOf.get(domainOf(r)) ?? 'other';
    out[g] = (out[g] ?? 0) + 1;
  }
  return out;
}

async function poolStatus(c: pg.PoolClient, w: WarmupSettings, pool: string, day: string) {
  const today = await ensureDay(c, w, pool, ALL, day);
  const groupDays: { g: LimitedGroup; d: WarmupDay }[] = [];
  for (const g of [...w.groups].sort()) groupDays.push({ g, d: await ensureDay(c, w, pool, g, day) });
  const historyOf = async (group: string) => {
    const rows = (await c.query<WarmupDay>(`SELECT ${DAY_COLUMNS} FROM flyttmail.warmup_days WHERE pool = $1 AND mailbox_group = $2 ORDER BY day DESC LIMIT 30`, [pool, group])).rows;
    const out = [];
    for (const h of rows) out.push({ day: h.day, limit: h.cap, used: h.used, reason: h.reason, ...(await dayHealth(c, h)) });
    return out;
  };
  const groups: Record<string, unknown> = {};
  for (const { g, d } of groupDays) groups[g] = { limit: d.cap, used: d.used, remaining: Math.max(0, d.cap - d.used), reason: d.reason, history: await historyOf(g) };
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
    groups,
    history: await historyOf(ALL),
  };
}

/**
 * For GET /admin/warmup. One IP: today, groups and history at the top level. Several pools: each under ip_pools
 * (with the organization it is dedicated to), and today holds the sum over all pools.
 */
export async function warmupStatus(db: pg.Pool, w: WarmupSettings, at: Date = new Date()) {
  if (w.transports.length === 0) return { enabled: false as const };
  const day = utcDay(at);
  const base = { enabled: true as const, transports: w.transports, target_daily: w.targetDaily };
  return transaction(db, async (c) => {
    if (w.ipPools.length === 0) return { ...base, ...(await poolStatus(c, w, SINGLE_POOL, day)) };
    const owners = await dedicatedPools(c);
    const pools: Record<string, { dedicated_to: string | null } & Awaited<ReturnType<typeof poolStatus>>> = {};
    for (const p of [...w.ipPools].sort()) pools[p] = { dedicated_to: owners.get(p) ?? null, ...(await poolStatus(c, w, p, day)) };
    const ordered = Object.fromEntries(w.ipPools.map((p) => [p, pools[p]]));
    const sum = (k: 'limit' | 'used' | 'remaining' | 'broadcast_limit' | 'broadcast_used') => Object.values(pools).reduce((a, p) => a + p.today[k], 0);
    return {
      ...base,
      today: { day, limit: sum('limit'), used: sum('used'), remaining: sum('remaining'), broadcast_limit: sum('broadcast_limit'), broadcast_used: sum('broadcast_used') },
      ip_pools: ordered,
      // Dedicated to an organization but no longer in WARMUP_IP_POOLS: that organization's mail waits.
      unconfigured_dedicated_pools: [...owners].filter(([p]) => !w.ipPools.includes(p)).map(([pool, organization_id]) => ({ pool, organization_id })),
    };
  });
}

