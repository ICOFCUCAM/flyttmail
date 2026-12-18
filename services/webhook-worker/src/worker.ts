// The webhook worker (WP 2.3; architecture spec §4 "Send webhook"): claims due deliveries from PostgreSQL, signs them
// with the endpoint's secret(s), posts them, and records the outcome. Deliveries are created by the database in the
// transaction that records the event (migration 0006, DD-15), so this worker only ever reads committed events.
// At least once: a claim is a lease (next_attempt_at moves forward first), so a worker that stops mid-request leaves
// the delivery to be retried when the lease runs out; receivers de-duplicate on webhook-id (the event id, CD-05).
// Runs as flyttmail_service; every statement names the organization.
import type pg from 'pg';
import { postJson, type PostOptions } from './http.ts';
import { buildPayload } from './payload.ts';
import { signature } from './sign.ts';

/** Retry caps after attempts 1–7 (5 s … 10 h, about 27 hours in all), each with full jitter; 8 attempts in all. */
export const WEBHOOK_BACKOFF_SECONDS = [5, 300, 1800, 7200, 18000, 36000, 36000];

export interface WebhookDeps {
  pool: pg.Pool;
  secrets: { field(reference: string, name: string): Promise<string> };
  http?: PostOptions;
  maxAttempts?: number;
  backoffSeconds?: number[];
  /** How long a claimed delivery is held before another worker may take it; longer than the request timeout. */
  leaseSeconds?: number;
  batchSize?: number;
  random?: () => number;
  now?: () => Date;
  log?: (line: string) => void;
}

interface Claimed {
  id: string;
  organization_id: string;
  endpoint_id: string;
  event_id: string;
  event_type: string;
  attempts: number;
  /** The exact body of the first attempt, once built. */
  payload: string | null;
  url: string;
  signing_secret_ref: string;
  previous_secret_ref: string | null;
  previous_secret_expires_at: Date | null;
}

export type DeliveryOutcome = 'succeeded' | 'retrying' | 'failed' | 'internal_error';

/** Takes up to batchSize due deliveries of enabled endpoints; deliveries of disabled endpoints wait for re-enabling. */
export async function claimDeliveries(deps: WebhookDeps): Promise<Claimed[]> {
  return (
    await deps.pool.query<Claimed>(
      `WITH due AS (
         SELECT d.id FROM flyttmail.webhook_deliveries d
         JOIN flyttmail.webhook_endpoints e ON e.id = d.endpoint_id AND e.organization_id = d.organization_id
         WHERE d.status IN ('pending', 'retrying') AND d.next_attempt_at <= now() AND e.enabled
         ORDER BY d.next_attempt_at LIMIT $1 FOR UPDATE OF d SKIP LOCKED)
       UPDATE flyttmail.webhook_deliveries d SET attempts = d.attempts + 1, next_attempt_at = now() + make_interval(secs => $2)
       FROM due, flyttmail.webhook_endpoints e
       WHERE d.id = due.id AND e.id = d.endpoint_id AND e.organization_id = d.organization_id
       RETURNING d.id, d.organization_id, d.endpoint_id, d.event_id, d.event_type, d.attempts, d.payload,
                 e.url, e.signing_secret_ref, e.previous_secret_ref, e.previous_secret_expires_at`,
      [deps.batchSize ?? 20, deps.leaseSeconds ?? 60],
    )
  ).rows;
}

/** Records the result, unless the delivery changed meanwhile (replayed or deleted): then the replay wins. */
async function record(deps: WebhookDeps, d: Claimed, set: string, params: unknown[]): Promise<void> {
  await deps.pool.query(`UPDATE flyttmail.webhook_deliveries SET ${set} WHERE id = $1 AND organization_id = $2 AND attempts = $3`, [d.id, d.organization_id, d.attempts, ...params]);
}

export async function deliverOne(deps: WebhookDeps, d: Claimed): Promise<DeliveryOutcome> {
  const log = deps.log ?? ((l: string) => console.log(l));
  let body: string;
  let secrets: string[];
  try {
    if (d.payload !== null) body = d.payload;
    else {
      const payload = await buildPayload(deps.pool, d.organization_id, d.event_id, d.event_type);
      if (!payload) {
        await record(deps, d, "status = 'failed', next_attempt_at = NULL, last_error = 'the event no longer exists'", []);
        return 'failed';
      }
      body = JSON.stringify(payload);
      await record(deps, d, 'payload = $4', [body]);
    }
    const now = deps.now?.() ?? new Date();
    secrets = [await deps.secrets.field(d.signing_secret_ref, 'signing_secret')];
    if (d.previous_secret_ref && d.previous_secret_expires_at && d.previous_secret_expires_at > now) secrets.push(await deps.secrets.field(d.previous_secret_ref, 'signing_secret'));
  } catch (err) {
    // FlyttMail's fault (secret store, database), not the receiver's: the attempt is not counted.
    log(`webhook delivery ${d.id}: ${(err as Error).message}`);
    await record(deps, d, "attempts = attempts - 1, next_attempt_at = now() + interval '60 seconds', last_error = $4", ['internal error; retrying']).catch(() => {});
    return 'internal_error';
  }

  const timestamp = Math.floor((deps.now?.() ?? new Date()).getTime() / 1000);
  const result = await postJson(
    d.url,
    body,
    {
      'content-type': 'application/json',
      'user-agent': 'FlyttMail-Webhooks/1.0',
      'webhook-id': d.event_id,
      'webhook-timestamp': String(timestamp),
      'webhook-signature': signature(secrets, d.event_id, timestamp, body),
    },
    deps.http,
  );
  const code = 'status' in result ? result.status : null;
  if (code !== null && code >= 200 && code < 300) {
    await record(deps, d, "status = 'succeeded', delivered_at = now(), next_attempt_at = NULL, last_status_code = $4, last_error = NULL", [code]);
    return 'succeeded';
  }
  const error = ('error' in result ? result.error : `HTTP ${code}`).slice(0, 500);
  if (d.attempts >= (deps.maxAttempts ?? 8)) {
    await record(deps, d, "status = 'failed', next_attempt_at = NULL, last_status_code = $4, last_error = $5", [code, error]);
    return 'failed';
  }
  const schedule = deps.backoffSeconds ?? WEBHOOK_BACKOFF_SECONDS;
  const cap = schedule[Math.min(d.attempts - 1, schedule.length - 1)]!;
  const delay = Math.max(1, Math.round((deps.random ?? Math.random)() * cap));
  await record(deps, d, "status = 'retrying', next_attempt_at = now() + make_interval(secs => $6), last_status_code = $4, last_error = $5", [code, error, delay]);
  return 'retrying';
}

/** One pass: claim what is due and deliver it, in parallel. Returns how many were claimed. */
export async function runOnce(deps: WebhookDeps): Promise<number> {
  const claimed = await claimDeliveries(deps);
  await Promise.all(claimed.map((d) => deliverOne(deps, d)));
  return claimed.length;
}

/** Runs passes until stopped; a full batch goes again at once, otherwise it waits intervalMs. */
export function startWebhookWorker(deps: WebhookDeps, intervalMs = 1000): { stop(): Promise<void> } {
  let running = true;
  let wake: (() => void) | undefined;
  const loop = (async () => {
    while (running) {
      let n = 0;
      try {
        n = await runOnce(deps);
      } catch (err) {
        (deps.log ?? console.error)(`webhook pass failed: ${(err as Error).message}`);
      }
      if (n < (deps.batchSize ?? 20) && running) await new Promise<void>((r) => ((wake = r), setTimeout(r, intervalMs)));
    }
  })();
  return {
    async stop() {
      running = false;
      wake?.();
      await loop;
    },
  };
}
