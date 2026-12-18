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
// Broadcasts may use only broadcastShare of a day's limit, so transactional mail keeps flowing.
// Mail that does not fit goes to the next provider in the failover chain (a relay, if D-23 keeps
// one) or waits for the next day.
import type { DB } from '../db.ts';
import type { WarmupSettings } from '../config.ts';
import { transaction } from '../db.ts';
import { now } from '../lib/util.ts';

/** One pool until Stage 5 brings several IP pools. */
export const POOL = 'own';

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
  day: string;
  count: number;
  broadcast: boolean;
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
export function dayHealth(db: DB, w: WarmupSettings, d: WarmupDay): DayHealth {
  const placeholders = w.providers.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT ev.type, ev.data_json FROM email_events ev JOIN emails e ON e.id = ev.email_id
       WHERE ev.created_at >= ? AND ev.created_at < ? AND ev.type IN ('email.bounced','email.complained')
         AND e.provider IN (${placeholders})`,
    )
    .all(`${d.day}T00:00:00`, `${nextDay(d.day)}T00:00:00`, ...w.providers) as { type: string; data_json: string }[];
  let hardBounces = 0;
  let complaints = 0;
  for (const r of rows) {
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

/** Today's row, created (with its limit) on first use. Call inside a transaction. */
function ensureDay(db: DB, w: WarmupSettings, day: string): WarmupDay {
  const existing = db.prepare('SELECT * FROM warmup_days WHERE pool = ? AND day = ?').get(POOL, day) as WarmupDay | undefined;
  if (existing) return existing;
  const prev = db.prepare('SELECT * FROM warmup_days WHERE pool = ? AND day < ? ORDER BY day DESC LIMIT 1').get(POOL, day) as WarmupDay | undefined;
  const { step, cap, reason } = nextLimit(w, prev, prev ? dayHealth(db, w, prev) : undefined);
  db.prepare('INSERT INTO warmup_days (pool, day, step, cap, reason, created_at) VALUES (?,?,?,?,?,?)').run(POOL, day, step, cap, reason, now());
  return db.prepare('SELECT * FROM warmup_days WHERE pool = ? AND day = ?').get(POOL, day) as unknown as WarmupDay;
}

/** Reserve room for `count` recipients today; undefined when it does not fit. */
export function reserve(db: DB, w: WarmupSettings, count: number, broadcast: boolean, at: Date = new Date()): Reservation | undefined {
  const day = utcDay(at);
  return transaction(db, () => {
    const d = ensureDay(db, w, day);
    if (d.used + count > d.cap) return undefined;
    if (broadcast && d.broadcast_used + count > Math.floor(d.cap * w.broadcastShare)) return undefined;
    db.prepare('UPDATE warmup_days SET used = used + ?, broadcast_used = broadcast_used + ? WHERE pool = ? AND day = ?').run(count, broadcast ? count : 0, POOL, day);
    return { day, count, broadcast };
  });
}

/** After sending: keep only what the warm-up providers actually accepted. */
export function settle(db: DB, r: Reservation, accepted: number): void {
  const release = r.count - Math.min(accepted, r.count);
  if (release === 0) return;
  db.prepare('UPDATE warmup_days SET used = MAX(0, used - ?), broadcast_used = MAX(0, broadcast_used - ?) WHERE pool = ? AND day = ?')
    .run(release, r.broadcast ? release : 0, POOL, r.day);
}

export function warmupStatus(db: DB, w: WarmupSettings, at: Date = new Date()) {
  if (w.providers.length === 0) return { enabled: false };
  const today = transaction(db, () => ensureDay(db, w, utcDay(at)));
  const history = db.prepare('SELECT * FROM warmup_days WHERE pool = ? ORDER BY day DESC LIMIT 30').all(POOL) as unknown as WarmupDay[];
  return {
    enabled: true,
    providers: w.providers,
    target_daily: w.targetDaily,
    today: {
      day: today.day,
      limit: today.cap,
      used: today.used,
      remaining: Math.max(0, today.cap - today.used),
      broadcast_limit: Math.floor(today.cap * w.broadcastShare),
      broadcast_used: today.broadcast_used,
      reason: today.reason,
    },
    history: history.map((d) => ({ day: d.day, limit: d.cap, used: d.used, reason: d.reason, ...dayHealth(db, w, d) })),
  };
}
