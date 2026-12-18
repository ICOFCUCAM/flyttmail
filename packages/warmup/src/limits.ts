import type { WarmupSettings } from './settings.ts';

// How each day's limit follows from the day before (ported from prototype/src/services/warmup.ts nextLimit):
//   - no history:                                                    the first schedule step
//   - hard-bounce or complaint rate above max × severeFactor:         halve (never below the first step)
//   - rate above the maximum:                                        hold
//   - less than minUsedShare of the limit used:                      hold (an idle IP builds no reputation)
//   - otherwise:                                                     next schedule step, then × growth, up to target
// Rates are judged only on days with at least minSample recipients sent.

export interface WarmupDay {
  pool: string;
  mailbox_group: string;
  /** YYYY-MM-DD, UTC. */
  day: string;
  step: number;
  cap: number;
  used: number;
  broadcast_used: number;
  reason: string;
}

export interface DayHealth {
  sent: number;
  hardBounces: number;
  complaints: number;
  bounceRate: number;
  complaintRate: number;
}

const pct = (x: number) => `${(x * 100).toFixed(2).replace(/\.?0+$/, '')}%`;

/** The limit for a new day, from the most recent earlier day. Pure, so the rules are testable. */
export function nextLimit(w: WarmupSettings, prev: WarmupDay | undefined, health: DayHealth | undefined): { step: number; cap: number; reason: string } {
  const first = w.schedule[0];
  if (!prev) return { step: 0, cap: Math.min(first, w.targetDaily), reason: 'start of warm-up' };
  const judged = health !== undefined && health.sent >= w.minSample;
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
  if (prev.used < prev.cap * w.minUsedShare) return { step: prev.step, cap: prev.cap, reason: `held: ${prev.day} used ${prev.used} of ${prev.cap}` };
  if (prev.cap >= w.targetDaily) return { step: prev.step, cap: w.targetDaily, reason: 'at target' };
  const step = prev.step + 1;
  const cap = Math.min(w.targetDaily, step < w.schedule.length ? Math.max(w.schedule[step], prev.cap) : Math.ceil(prev.cap * w.growth));
  return { step, cap, reason: `grew: ${prev.day} used ${prev.used} of ${prev.cap}, clean` };
}

export const utcDay = (at: Date = new Date()) => at.toISOString().slice(0, 10);

export const nextDay = (day: string) => utcDay(new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000));

/** Start of the next UTC day, plus up to 20 minutes so held mail does not all leave at midnight. */
export function nextDayStart(at: Date = new Date(), jitterMs = Math.floor(Math.random() * 20 * 60_000)): Date {
  return new Date(Date.parse(`${nextDay(utcDay(at))}T00:00:00Z`) + jitterMs);
}
