// Email automation: event- or signup-triggered workflows of send / wait / condition steps.
// Examples: welcome sequences, password resets, reminders, trial-ending nudges.
import type { DB } from '../db.ts';
import { ApiError, newId, now, parseJson } from '../lib/util.ts';
import { matches, validateConditions, type Condition } from './segments.ts';

export type Step =
  | { type: 'send'; template: string; from: string; subject?: string; reply_to?: string }
  | { type: 'wait'; seconds: number }
  | { type: 'condition'; conditions: Condition[]; else?: 'stop' | number };

export type TriggerType = 'event' | 'contact.created';

export function parseDuration(v: unknown): number {
  if (typeof v === 'number' && v >= 0) return v;
  const m = typeof v === 'string' && v.match(/^(\d+)\s*(s|m|h|d)$/);
  if (!m) throw new ApiError(422, 'validation_error', `Invalid duration ${String(v)} (use e.g. 30m, 2h, 3d or seconds)`);
  return Number(m[1]) * { s: 1, m: 60, h: 3600, d: 86400 }[m[2] as 's' | 'm' | 'h' | 'd'];
}

export function validateSteps(raw: unknown): Step[] {
  if (!Array.isArray(raw) || raw.length === 0) throw new ApiError(422, 'validation_error', 'steps must be a non-empty array');
  return raw.map((s, i): Step => {
    switch (s?.type) {
      case 'send':
        if (!s.template || !s.from) throw new ApiError(422, 'validation_error', `Step ${i}: send needs template and from`);
        return { type: 'send', template: String(s.template), from: String(s.from), subject: s.subject, reply_to: s.reply_to };
      case 'wait':
        return { type: 'wait', seconds: parseDuration(s.duration ?? s.seconds) };
      case 'condition': {
        const elseStep = s.else ?? 'stop';
        if (elseStep !== 'stop' && !(Number.isInteger(elseStep) && elseStep > i && elseStep < raw.length)) {
          throw new ApiError(422, 'validation_error', `Step ${i}: else must be "stop" or the index of a later step`);
        }
        return { type: 'condition', conditions: validateConditions(s.conditions), else: elseStep };
      }
      default:
        throw new ApiError(422, 'validation_error', `Step ${i}: type must be send, wait or condition`);
    }
  });
}

/** Start a run of every enabled automation listening for this trigger. Returns the run ids. */
export function startAutomations(db: DB, accountId: string, trigger: TriggerType, value: string | null, email: string, data: Record<string, unknown>): string[] {
  const rows = db
    .prepare(
      `SELECT id FROM automations WHERE account_id = ? AND enabled = 1 AND trigger_type = ?
       AND (trigger_value IS NULL OR trigger_value = ?)`,
    )
    .all(accountId, trigger, value) as { id: string }[];
  const ts = now();
  return rows.map((r) => {
    const id = newId('run');
    db.prepare('INSERT INTO automation_runs (id, automation_id, account_id, email, data_json, next_run_at, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, r.id, accountId, email.toLowerCase(), JSON.stringify(data), ts, ts);
    return id;
  });
}

export interface RunRow {
  id: string;
  automation_id: string;
  account_id: string;
  email: string;
  data_json: string;
  step_index: number;
  status: string;
}

/**
 * Advance one run until it waits or finishes. `send` is injected so this module stays free of
 * the email engine (and its quota checks).
 */
export function advanceRun(db: DB, run: RunRow, send: (step: Extract<Step, { type: 'send' }>, email: string, vars: Record<string, unknown>) => void): void {
  const auto = db.prepare('SELECT steps_json, enabled FROM automations WHERE id = ?').get(run.automation_id) as
    | { steps_json: string; enabled: number }
    | undefined;
  if (!auto || !auto.enabled) {
    db.prepare("UPDATE automation_runs SET status = 'canceled', completed_at = ? WHERE id = ?").run(now(), run.id);
    return;
  }
  const steps = parseJson<Step[]>(auto.steps_json, []);
  const vars = { ...parseJson<Record<string, unknown>>(run.data_json, {}), email: run.email };
  let i = run.step_index;
  let guard = 0;
  while (i < steps.length && guard++ < 100) {
    const step = steps[i];
    if (step.type === 'send') {
      send(step, run.email, vars);
      i++;
    } else if (step.type === 'wait') {
      const at = new Date(Date.now() + step.seconds * 1000).toISOString();
      db.prepare('UPDATE automation_runs SET step_index = ?, next_run_at = ? WHERE id = ?').run(i + 1, at, run.id);
      return;
    } else if (matches(vars, step.conditions)) {
      i++;
    } else if (step.else === 'stop' || step.else === undefined) {
      i = steps.length;
    } else {
      i = step.else;
    }
  }
  db.prepare("UPDATE automation_runs SET step_index = ?, status = 'completed', completed_at = ? WHERE id = ?").run(i, now(), run.id);
}
