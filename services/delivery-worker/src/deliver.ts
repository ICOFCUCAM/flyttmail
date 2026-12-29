import type pg from 'pg';
import type { ContentStore } from '@flyttmail/content-store';
import type { SendJob } from '@flyttmail/queues';
import type { MailBrand } from '@flyttmail/shared-security';
import { classifyDomains, countByGroup, domainOf, nextDayStart, reserve, settle, type MailboxGroup, type MxResolver, type Reservation, type WarmupSettings } from '@flyttmail/warmup';
import { buildMessage, returnPath, type ContentDoc, type DkimKey } from './message.ts';
import type { AttemptResult, Transport } from './transports.ts';

// The delivery worker's job (architecture spec §4, from "Render and sign" to "record events"), ported from
// prototype/src/worker.ts processEmail. It runs as flyttmail_service: every statement names the organization.

/** Retry schedule for deferred mail: 1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h (the prototype's), with full jitter. */
export const BACKOFF_SECONDS = [60, 300, 900, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];

export interface DeliveryDeps {
  /** flyttmail_service. */
  pool: pg.Pool;
  store: ContentStore;
  /** Resolves `*_ref` columns (DKIM keys) through the secret store (WP 0.4). */
  secrets: { field(reference: string, name: string): Promise<string> };
  /** In priority order; the next is tried only when one is unavailable before the body (the duplicate rule). */
  transports: Transport[];
  /** FlyttMail's own second signature (feedback loops), if configured. */
  platformDkim?: { domain: string; selector: string; keyRef: string };
  /** The platform's header names on outgoing mail (HEADER_PREFIX, FEEDBACK_ID_SENDER; white label). Default: FlyttMail's. */
  brand?: MailBrand;
  /** Attempts before deferred recipients fail. Default 8. */
  maxAttempts?: number;
  backoffSeconds?: number[];
  /** For tests: the source of jitter. */
  random?: () => number;
  /**
   * IP warm-up (packages/warmup): the transports in `settings.transports` send from FlyttMail's own IPs and share
   * daily limits per IP pool and mailbox provider. Mail that does not fit skips them (to a fallback relay, if the
   * chain has one) or waits for the next UTC day. Off when absent or when `settings.transports` is empty.
   */
  warmup?: { settings: WarmupSettings; resolver?: MxResolver; now?: () => Date; holdJitterMs?: () => number };
}

export type Outcome = 'missing' | 'not_claimable' | 'held' | 'warmup_hold' | 'sent' | 'bounced' | 'failed' | 'suppressed' | 'deferred' | 'delivery_uncertain';

const CLAIMABLE = ['accepted', 'queued', 'deferred'];

interface Claimed {
  previous: string;
  stream: string;
  domainId: string;
  campaignId: string | null;
  contentRef: string | null;
  contentPurgedAt: Date | null;
}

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

const event = (c: pg.PoolClient, org: string, message: string, type: string, recipientId: string | null, data: Record<string, unknown> = {}) =>
  // clock_timestamp: several events in one transaction keep their order in the timeline.
  c.query('INSERT INTO flyttmail.email_events (organization_id, message_id, recipient_id, type, data, occurred_at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())', [org, message, recipientId, type, data]);

const deadLetter = (c: pg.PoolClient, org: string, message: string, reason: string, payload: Record<string, unknown> = {}) =>
  c.query("INSERT INTO flyttmail.dead_letters (organization_id, kind, ref_id, reason, payload) VALUES ($1, 'delivery', $2, $3, $4)", [org, message, reason, payload]);

/** Takes the message for this worker: `sending`. Only one worker can; anything not waiting to be sent is left alone. */
async function claim(pool: pg.Pool, job: SendJob): Promise<Claimed | 'missing' | 'not_claimable' | 'held' | 'closed'> {
  return transaction(pool, async (c) => {
    const m = (
      await c.query<{ message_status: string; stream: string; domain_id: string; campaign_id: string | null; content_ref: string | null; content_purged_at: Date | null; org_status: string }>(
        `SELECT m.message_status, m.stream, m.domain_id, m.campaign_id, m.content_ref, m.content_purged_at, o.status AS org_status
         FROM flyttmail.messages m JOIN flyttmail.organizations o ON o.id = m.organization_id
         WHERE m.id = $1 AND m.organization_id = $2 FOR UPDATE OF m`,
        [job.message_id, job.organization_id],
      )
    ).rows[0];
    if (!m) return 'missing';
    if (!CLAIMABLE.includes(m.message_status)) return 'not_claimable';
    // A deferred message waits for its retry row: the scheduler deletes the row when it is due and publishes the job.
    // Any other job for it (a stalled job redelivered, a duplicate) would cut the backoff short.
    if (m.message_status === 'deferred') {
      const waiting = await c.query("SELECT 1 FROM flyttmail.retry_jobs WHERE kind = 'delivery' AND ref_id = $1 AND organization_id = $2", [job.message_id, job.organization_id]);
      if (waiting.rowCount) return 'not_claimable';
    }
    // A suspended organization's mail is held, not dropped, until it is reinstated (as the prototype).
    if (m.org_status === 'suspended') return 'held';
    if (m.org_status === 'closed') return 'closed';
    await c.query("UPDATE flyttmail.messages SET message_status = 'sending', updated_at = now() WHERE id = $1", [job.message_id]);
    return { previous: m.message_status, stream: m.stream, domainId: m.domain_id, campaignId: m.campaign_id, contentRef: m.content_ref, contentPurgedAt: m.content_purged_at };
  });
}

/** Every waiting recipient fails and the message with them; nothing is sent. */
async function failMessage(pool: pg.Pool, job: SendJob, reason: string, deadLetterReason: string | null): Promise<'failed'> {
  await transaction(pool, async (c) => {
    const org = job.organization_id;
    const rec = await c.query<{ id: string }>(
      "UPDATE flyttmail.recipients SET status = 'failed', last_event_at = now() WHERE message_id = $1 AND organization_id = $2 AND status IN ('pending', 'deferred') RETURNING id",
      [job.message_id, org],
    );
    for (const r of rec.rows) await event(c, org, job.message_id, 'failed', r.id, { reason });
    await c.query("UPDATE flyttmail.messages SET message_status = 'failed', updated_at = now() WHERE id = $1 AND organization_id = $2", [job.message_id, org]);
    if (deadLetterReason) await deadLetter(c, org, job.message_id, deadLetterReason);
  });
  return 'failed';
}

export async function deliverMessage(deps: DeliveryDeps, job: SendJob): Promise<Outcome> {
  const claimed = await claim(deps.pool, job);
  if (claimed === 'closed') return failMessage(deps.pool, job, 'organization_closed', null);
  if (typeof claimed === 'string') return claimed;
  const org = job.organization_id;
  const id = job.message_id;

  // Until a transport has the message, any error puts it back as it was and the job is retried (BullMQ).
  let prepared: Awaited<ReturnType<typeof prepare>>;
  try {
    prepared = await prepare(deps, job, claimed);
  } catch (err) {
    await deps.pool.query("UPDATE flyttmail.messages SET message_status = $3, updated_at = now() WHERE id = $1 AND organization_id = $2 AND message_status = 'sending'", [id, org, claimed.previous]);
    throw err;
  }
  if (prepared.kind === 'done') return prepared.outcome;

  const { raw, envelope, attempt, recipients } = prepared;

  // IP warm-up: reserve room for these recipients in an own-IP pool before anything is sent.
  const w = deps.warmup?.settings;
  const capped = new Set(w?.transports ?? []);
  let chain = deps.transports;
  let reservation: Reservation | undefined;
  let groupOf = new Map<string, MailboxGroup>();
  if (w && chain.some((t) => capped.has(t.name))) {
    try {
      groupOf = await classifyDomains(deps.pool, recipients.map((r) => domainOf(r.email)), deps.warmup!.resolver);
      const broadcast = claimed.stream === 'marketing' || claimed.campaignId !== null;
      reservation = await reserve(deps.pool, w, countByGroup(recipients.map((r) => r.email), groupOf), broadcast, deps.warmup!.now?.() ?? new Date(), org);
    } catch (err) {
      await deps.pool.query("UPDATE flyttmail.messages SET message_status = $3, updated_at = now() WHERE id = $1 AND organization_id = $2 AND message_status = 'sending'", [id, org, claimed.previous]);
      throw err;
    }
    if (!reservation) chain = chain.filter((t) => !capped.has(t.name));
    if (chain.length === 0) return holdForWarmup(deps, job, attempt, recipients);
  }
  // The own MTA sends from the pool's IP (infrastructure/mta IP_POOLS) and removes the header. It is prepended
  // unsigned, so the DKIM signatures stay valid, and only the own-IP transport ever sees it.
  const poolHeader = reservation && w!.ipPools.length > 0 ? Buffer.from(`${deps.brand?.poolHeader ?? 'X-Flyttmail-Pool'}: ${reservation.pool}\r\n`) : null;

  const tried: { transport: string; result: AttemptResult }[] = [];
  let answer: { transport: string; result: AttemptResult } | undefined;
  for (const t of chain) {
    let result: AttemptResult;
    try {
      result = await t.send(poolHeader && capped.has(t.name) ? Buffer.concat([poolHeader, raw]) : raw, envelope);
    } catch (err) {
      // A transport that throws instead of answering has not been handed anything we know of.
      result = { outcome: 'unavailable', stage: 'connect', response: `unexpected error: ${(err as Error).message}`, code: null };
    }
    tried.push({ transport: t.name, result });
    if (result.outcome !== 'unavailable') {
      answer = { transport: t.name, result };
      break;
    }
  }

  // The transport has spoken; from here a failure to record leaves the message `sending`, and the scheduler's sweep
  // makes it delivery_uncertain. It is never sent again blindly.
  return transaction(deps.pool, async (c) => {
    const names = chain.map((t) => t.name);
    const viaPool = (transport: string) => (reservation && capped.has(transport) ? reservation.pool : undefined);
    for (const [i, t] of tried.entries()) {
      const r = t.result;
      const outcome =
        r.outcome === 'uncertain' ? 'uncertain'
        : r.outcome === 'unavailable' ? 'deferred'
        : r.recipients.some((x) => x.outcome === 'accepted') ? 'sent'
        : r.recipients.every((x) => x.outcome === 'bounced') ? 'bounced'
        : r.recipients.every((x) => x.outcome === 'failed' || x.outcome === 'bounced') ? 'failed'
        : 'deferred';
      await c.query(
        `INSERT INTO flyttmail.delivery_attempts (organization_id, message_id, attempt_number, smtp_stage, outcome, response_code, response_text, routing_decision, recipients, finished_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, clock_timestamp())`,
        [
          org,
          id,
          attempt,
          r.stage,
          outcome,
          r.code,
          r.response.slice(0, 2000),
          { transport: t.transport, chain: names, position: i, ...(viaPool(t.transport) ? { ip_pool: viaPool(t.transport) } : {}) },
          // Each recipient's answer, for the message log (migration 0008); none when the provider was not reached.
          JSON.stringify(r.outcome === 'answered' ? r.recipients.map((x) => ({ email: x.email, outcome: x.outcome, response: x.response.slice(0, 500) })) : []),
        ],
      );
    }

    if (reservation) {
      // Keep only what the own-IP transport took; an uncertain attempt there may have been sent, so it counts.
      const own = answer !== undefined && capped.has(answer.transport);
      const took =
        !own ? []
        : answer!.result.outcome === 'uncertain' ? recipients.map((r) => r.email)
        : answer!.result.outcome === 'answered' ? answer!.result.recipients.filter((x) => x.outcome === 'accepted').map((x) => x.email)
        : [];
      await settle(c, reservation, countByGroup(took, groupOf));
      // The pool this message went out from, so its later bounces and complaints count against that IP.
      if (took.length > 0) await c.query('UPDATE flyttmail.messages SET ip_pool = $3 WHERE id = $1 AND organization_id = $2', [id, org, reservation.pool]);
    }

    if (answer?.result.outcome === 'uncertain') {
      const r = answer.result;
      await c.query("UPDATE flyttmail.messages SET message_status = 'delivery_uncertain', updated_at = now() WHERE id = $1 AND organization_id = $2", [id, org]);
      await event(c, org, id, 'delivery_uncertain', null, { transport: answer.transport, smtp_stage: r.stage, response: r.response });
      await deadLetter(c, org, id, 'delivery_uncertain: no final reply after the body; reconcile before any resend', { transport: answer.transport, smtp_stage: r.stage });
      return 'delivery_uncertain';
    }

    const answered = new Map(answer?.result.outcome === 'answered' ? answer.result.recipients.map((x) => [x.email, x]) : []);
    const lastResponse = answer?.result.response ?? tried.map((t) => `${t.transport}: ${t.result.response}`).join('; ');
    const deferred: { id: string; response: string }[] = [];
    let accepted = 0;
    for (const r of recipients) {
      const res = answered.get(r.email);
      if (!res || res.outcome === 'deferred') {
        deferred.push({ id: r.id, response: res?.response ?? lastResponse });
        continue;
      }
      if (res.outcome === 'accepted') {
        accepted++;
        await c.query("UPDATE flyttmail.recipients SET status = 'sent', last_event_at = now() WHERE id = $1", [r.id]);
        await event(c, org, id, 'sent', r.id, { transport: answer!.transport, response: res.response });
      } else if (res.outcome === 'bounced') {
        await c.query("UPDATE flyttmail.recipients SET status = 'bounced', last_event_at = now() WHERE id = $1", [r.id]);
        await event(c, org, id, 'bounced', r.id, { type: 'hard', transport: answer!.transport, response: res.response });
        // A hard bounce suppresses the address for every stream (prototype; plan §7).
        await c.query(
          `INSERT INTO flyttmail.suppressions (organization_id, email, reason, stream, source_message_id) VALUES ($1, $2, 'hard_bounce', NULL, $3)
           ON CONFLICT (organization_id, lower(email), coalesce(stream, '*')) DO NOTHING`,
          [org, r.email, id],
        );
      } else {
        await c.query("UPDATE flyttmail.recipients SET status = 'failed', last_event_at = now() WHERE id = $1", [r.id]);
        await event(c, org, id, 'failed', r.id, { transport: answer!.transport, response: res.response });
      }
    }
    if (accepted > 0) {
      await c.query('UPDATE flyttmail.messages SET sent_at = coalesce(sent_at, now()), provider_message_id = coalesce($3, provider_message_id) WHERE id = $1 AND organization_id = $2', [
        id,
        org,
        answer?.result.outcome === 'answered' ? answer.result.providerMessageId : null,
      ]);
    }

    const maxAttempts = deps.maxAttempts ?? 8;
    if (deferred.length > 0 && attempt < maxAttempts) {
      const schedule = deps.backoffSeconds ?? BACKOFF_SECONDS;
      const cap = schedule[Math.min(attempt - 1, schedule.length - 1)];
      // Full jitter (architecture spec §4): spreads a burst of retries over the whole interval.
      const delay = Math.max(1, Math.round((deps.random ?? Math.random)() * cap));
      const next = (await c.query<{ at: Date }>('SELECT now() + make_interval(secs => $1) AS at', [delay])).rows[0].at;
      for (const d of deferred) {
        await c.query("UPDATE flyttmail.recipients SET status = 'deferred', last_event_at = now() WHERE id = $1", [d.id]);
        await event(c, org, id, 'deferred', d.id, { attempt, response: d.response, next_attempt_at: next.toISOString() });
      }
      await c.query(
        `INSERT INTO flyttmail.retry_jobs (organization_id, kind, ref_id, attempt, run_at, last_error) VALUES ($1, 'delivery', $2, $3, $4, $5)
         ON CONFLICT (ref_id) WHERE kind = 'delivery' DO UPDATE SET attempt = EXCLUDED.attempt, run_at = EXCLUDED.run_at, last_error = EXCLUDED.last_error`,
        [org, id, attempt + 1, next, deferred[0].response.slice(0, 2000)],
      );
      await c.query("UPDATE flyttmail.messages SET message_status = 'deferred', updated_at = now() WHERE id = $1 AND organization_id = $2", [id, org]);
      return 'deferred';
    }
    for (const d of deferred) {
      await c.query("UPDATE flyttmail.recipients SET status = 'failed', last_event_at = now() WHERE id = $1", [d.id]);
      await event(c, org, id, 'failed', d.id, { attempts: attempt, response: d.response });
    }
    if (deferred.length > 0) await deadLetter(c, org, id, `retries exhausted after ${attempt} attempts`, { last_error: deferred[0].response.slice(0, 2000) });
    return finish(c, org, id);
  });
}

/**
 * Today's warm-up limit is used up and no other transport may take the mail: it waits for the next UTC day. Not a
 * delivery attempt: no attempt row, and the retry limit is not touched.
 */
async function holdForWarmup(deps: DeliveryDeps, job: SendJob, attempt: number, recipients: { id: string }[]): Promise<'warmup_hold'> {
  const org = job.organization_id;
  const id = job.message_id;
  const at = deps.warmup?.now?.() ?? new Date();
  const next = nextDayStart(at, deps.warmup?.holdJitterMs?.());
  await transaction(deps.pool, async (c) => {
    for (const r of recipients) {
      await c.query("UPDATE flyttmail.recipients SET status = 'deferred', last_event_at = now() WHERE id = $1 AND organization_id = $2", [r.id, org]);
      await event(c, org, id, 'deferred', r.id, { reason: 'warmup_daily_limit', next_attempt_at: next.toISOString() });
    }
    await c.query(
      `INSERT INTO flyttmail.retry_jobs (organization_id, kind, ref_id, attempt, run_at, last_error) VALUES ($1, 'delivery', $2, $3, $4, 'warm-up daily limit reached')
       ON CONFLICT (ref_id) WHERE kind = 'delivery' DO UPDATE SET attempt = EXCLUDED.attempt, run_at = EXCLUDED.run_at, last_error = EXCLUDED.last_error`,
      [org, id, attempt, next],
    );
    await c.query("UPDATE flyttmail.messages SET message_status = 'deferred', updated_at = now() WHERE id = $1 AND organization_id = $2", [id, org]);
  });
  return 'warmup_hold';
}

/** The message's final state from its recipients: any sent → sent; else any bounced → bounced; all suppressed → suppressed; else failed. */
async function finish(c: pg.PoolClient, org: string, id: string): Promise<Outcome> {
  const s = (await c.query<{ status: string }>('SELECT status FROM flyttmail.recipients WHERE message_id = $1 AND organization_id = $2', [id, org])).rows.map((r) => r.status);
  const status = s.includes('sent') ? 'sent' : s.includes('bounced') ? 'bounced' : s.length > 0 && s.every((x) => x === 'suppressed') ? 'suppressed' : 'failed';
  await c.query('UPDATE flyttmail.messages SET message_status = $3, updated_at = now() WHERE id = $1 AND organization_id = $2', [id, org, status]);
  return status as Outcome;
}

/** Everything the attempt needs, read before anything is sent. Suppressions apply on the first attempt. */
async function prepare(deps: DeliveryDeps, job: SendJob, m: Claimed) {
  const org = job.organization_id;
  const id = job.message_id;
  const { pool } = deps;
  const domain = (
    await pool.query<{ domain_name: string; dkim_selector: string; dkim_private_key_ref: string; return_path_subdomain: string; verification_status: string; deleted: boolean }>(
      'SELECT domain_name, dkim_selector, dkim_private_key_ref, return_path_subdomain, verification_status, deleted_at IS NOT NULL AS deleted FROM flyttmail.domains WHERE id = $1 AND organization_id = $2',
      [m.domainId, org],
    )
  ).rows[0];
  const attempt = Number((await pool.query<{ n: string }>('SELECT count(DISTINCT attempt_number) AS n FROM flyttmail.delivery_attempts WHERE message_id = $1 AND organization_id = $2', [id, org])).rows[0].n) + 1;
  let recipients = (
    await pool.query<{ id: string; email: string }>("SELECT id, email FROM flyttmail.recipients WHERE message_id = $1 AND organization_id = $2 AND status IN ('pending', 'deferred') ORDER BY id", [id, org])
  ).rows;

  if (attempt === 1 && recipients.length > 0) {
    const suppressed = new Set(
      (
        await pool.query<{ email: string }>(
          'SELECT lower(email) AS email FROM flyttmail.suppressions WHERE organization_id = $1 AND lower(email) = ANY($2) AND (stream IS NULL OR stream = $3)',
          [org, recipients.map((r) => r.email.toLowerCase()), m.stream],
        )
      ).rows.map((r) => r.email),
    );
    const hit = recipients.filter((r) => suppressed.has(r.email.toLowerCase()));
    if (hit.length > 0) {
      await transaction(pool, async (c) => {
        for (const r of hit) {
          await c.query("UPDATE flyttmail.recipients SET status = 'suppressed', last_event_at = now() WHERE id = $1", [r.id]);
          await event(c, org, id, 'suppressed', r.id, { reason: 'Recipient is on the suppression list' });
        }
      });
      recipients = recipients.filter((r) => !suppressed.has(r.email.toLowerCase()));
    }
  }
  if (recipients.length === 0) return { kind: 'done' as const, outcome: await transaction(pool, (c) => finish(c, org, id)) };

  const raw = m.contentRef && !m.contentPurgedAt ? await deps.store.get(m.contentRef) : null;
  if (!domain || !raw) {
    return { kind: 'done' as const, outcome: await failMessage(pool, job, !domain ? 'domain_missing' : 'content_missing', `cannot build the message: ${!domain ? 'its domain is gone' : 'its content is gone'}`) };
  }
  // Sending from a domain stops when it is deleted or loses its verification (contract verifyDomain; WP 1.2): mail
  // accepted before is failed, not sent unsigned or from records the owner took away. Not a dead letter: expected.
  if (domain.deleted) return { kind: 'done' as const, outcome: await failMessage(pool, job, 'domain_deleted', null) };
  if (domain.verification_status !== 'verified') return { kind: 'done' as const, outcome: await failMessage(pool, job, 'domain_not_verified', null) };
  const doc = JSON.parse(raw.toString('utf8')) as ContentDoc;
  const attachments: Buffer[] = [];
  for (const a of doc.attachments) {
    const b = await deps.store.get(a.ref);
    if (!b) return { kind: 'done' as const, outcome: await failMessage(pool, job, 'content_missing', 'cannot build the message: an attachment is gone') };
    attachments.push(b);
  }
  const dkim: DkimKey[] = [{ domainName: domain.domain_name, keySelector: domain.dkim_selector, privateKey: await deps.secrets.field(domain.dkim_private_key_ref, 'private_key') }];
  const p = deps.platformDkim;
  if (p && p.domain !== domain.domain_name) dkim.push({ domainName: p.domain, keySelector: p.selector, privateKey: await deps.secrets.field(p.keyRef, 'private_key') });

  const message = await buildMessage({ messageId: id, organizationId: org, domain: domain.domain_name, doc, attachments, dkim, campaignId: m.campaignId, brand: deps.brand });
  return {
    kind: 'send' as const,
    raw: message,
    attempt,
    recipients,
    envelope: { from: returnPath(id, domain.return_path_subdomain, domain.domain_name), to: recipients.map((r) => r.email), envelopeId: id },
  };
}
