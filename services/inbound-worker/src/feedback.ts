// Feedback from FlyttMail's own MTA (ADR-006, infrastructure/mta), ported from prototype/src/services/dsn.ts and
// arf.ts to PostgreSQL. Postfix pipes every message for a VERP return path (bounce+<message id>@bounces.<domain>) and
// for fbl@<MTA host> to POST /feedback/mta/:token (files/dsn-forward). Two kinds of report arrive:
//   - delivery status notifications (RFC 3464): from Postfix itself (the worker asked for NOTIFY=SUCCESS,FAILURE,DELAY
//     with the message id as ENVID) and from remote servers that accepted a message and bounced it later;
//   - complaint reports (ARF, RFC 5965) from mailbox providers' feedback loops (Yahoo CFL, Microsoft JMRP).
// Runs as flyttmail_service; every statement names the organization. Each report is applied in one transaction with
// the message row locked, so two reports about one message (or the MTA retrying a pipe) are applied one after the other.
import type pg from 'pg';
import { addresses, COMPLAINT_TYPES, messageIdOf, parseArf, parseDsn, parseVerp, type Arf, type Dsn } from './reports.ts';

export interface FeedbackResult {
  outcome: 'processed' | 'ignored';
  reason?: string;
  /** Events recorded; 0 when the report repeats one already applied. */
  events: number;
}

const ignored = (reason: string): FeedbackResult => ({ outcome: 'ignored', reason, events: 0 });

interface Message {
  id: string;
  organization_id: string;
  message_status: string;
  domain_name: string;
  return_path_subdomain: string;
}
interface Recipient {
  id: string;
  email: string;
  status: string;
}

/** Message states a report may move: the message went out (or may have: `delivery_uncertain`). */
const REPORTABLE = ['sent', 'delivered', 'bounced', 'complained', 'delivery_uncertain'];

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

async function lockMessage(c: pg.PoolClient, id: string): Promise<Message | undefined> {
  return (
    await c.query<Message>(
      `SELECT m.id, m.organization_id, m.message_status, d.domain_name, d.return_path_subdomain
       FROM flyttmail.messages m JOIN flyttmail.domains d ON d.id = m.domain_id AND d.organization_id = m.organization_id
       WHERE m.id = $1 FOR UPDATE OF m`,
      [id],
    )
  ).rows[0];
}

/**
 * The recipients a report may be about: those the message was handed over for. On a `delivery_uncertain` message
 * nobody knows yet; a report about one of its recipients is the evidence that it went out.
 */
async function reportable(c: pg.PoolClient, m: Message): Promise<Map<string, Recipient>> {
  const rows = (await c.query<Recipient>('SELECT id, lower(email) AS email, status FROM flyttmail.recipients WHERE message_id = $1 AND organization_id = $2 FOR UPDATE', [m.id, m.organization_id])).rows;
  const ok = new Set(['sent', 'delivered', 'bounced', 'complained', ...(m.message_status === 'delivery_uncertain' ? ['pending'] : [])]);
  return new Map(rows.filter((r) => ok.has(r.status)).map((r) => [r.email, r]));
}

const event = (c: pg.PoolClient, m: Message, type: string, recipientId: string | null, data: Record<string, unknown>) =>
  c.query('INSERT INTO flyttmail.email_events (organization_id, message_id, recipient_id, type, data, occurred_at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())', [
    m.organization_id,
    m.id,
    recipientId,
    type,
    data,
  ]);

/** A report of this kind about this recipient was applied before (the MTA retries a pipe that timed out). */
async function seen(c: pg.PoolClient, m: Message, type: string, recipientId: string | null, report: 'dsn' | 'arf'): Promise<boolean> {
  return (
    (
      await c.query(
        `SELECT 1 FROM flyttmail.email_events WHERE message_id = $1 AND organization_id = $2 AND type = $3 AND recipient_id IS NOT DISTINCT FROM $4
         AND data->>'provider' = 'mta' AND data->>'report' = $5 LIMIT 1`,
        [m.id, m.organization_id, type, recipientId, report],
      )
    ).rowCount ?? 0
  ) > 0;
}

const setRecipient = (c: pg.PoolClient, r: Recipient, status: string) =>
  // A complaint is the last word on a recipient: a later delivery report does not take it back.
  c.query("UPDATE flyttmail.recipients SET status = CASE WHEN status = 'complained' THEN status ELSE $2 END, last_event_at = now() WHERE id = $1", [r.id, status]);

const suppress = (c: pg.PoolClient, m: Message, email: string, reason: 'hard_bounce' | 'complaint') =>
  // For every stream, as the worker's hard bounces (prototype; plan §7).
  c.query(
    `INSERT INTO flyttmail.suppressions (organization_id, email, reason, stream, source_message_id) VALUES ($1, $2, $3, NULL, $4)
     ON CONFLICT (organization_id, lower(email), coalesce(stream, '*')) DO NOTHING`,
    [m.organization_id, email, reason, m.id],
  );

/**
 * The message's state from its recipients (plan §3.4: never more than the evidence shows): a complaint → complained;
 * else any recipient's server accepted it → delivered; else every recipient settled and one bounced → bounced; an
 * uncertain message whose every recipient the MTA reported on → sent.
 */
async function restate(c: pg.PoolClient, m: Message, complaintWithoutRecipient = false): Promise<void> {
  const s = (await c.query<{ status: string }>('SELECT status FROM flyttmail.recipients WHERE message_id = $1 AND organization_id = $2', [m.id, m.organization_id])).rows.map((r) => r.status);
  const next =
    complaintWithoutRecipient || s.includes('complained') ? 'complained'
    : s.includes('delivered') ? 'delivered'
    : s.includes('bounced') && !s.some((x) => x === 'sent' || x === 'pending' || x === 'deferred') ? 'bounced'
    // An uncertain message the MTA reports on was handed over after all.
    : m.message_status === 'delivery_uncertain' && s.includes('sent') && !s.includes('pending') ? 'sent'
    : null;
  if (!next || next === m.message_status || !REPORTABLE.includes(m.message_status)) return;
  await c.query('UPDATE flyttmail.messages SET message_status = $3, sent_at = coalesce(sent_at, now()), updated_at = now() WHERE id = $1 AND organization_id = $2', [m.id, m.organization_id, next]);
}

const providerEvent = (c: pg.PoolClient, m: Message, type: 'dsn' | 'arf', payload: Record<string, unknown>) =>
  c.query("INSERT INTO flyttmail.provider_events (organization_id, message_id, provider, event_type, payload) VALUES ($1, $2, 'own_mta', $3, $4)", [m.organization_id, m.id, type, payload]);

/**
 * Apply one message piped by the MTA. A DSN is found from the VERP recipient and must agree with its message (the
 * return-path host is the message's domain's; the envelope id, if present, is the message id; every reported
 * recipient is one the message went to), so a forged report about someone else's message changes nothing.
 */
export async function applyMtaFeedback(pool: pg.Pool, verpRecipient: string, raw: string, idHeaders?: string[]): Promise<FeedbackResult> {
  // Complaint reports arrive at fbl@<MTA host>, and occasionally at a return path.
  const arf = parseArf(raw);
  if (arf) return applyComplaint(pool, arf, idHeaders);
  const verp = parseVerp(verpRecipient);
  if (!verp) return ignored('not a FlyttMail return path');
  const dsn = parseDsn(raw);
  return transaction(pool, async (c) => {
    const m = await lockMessage(c, verp.messageId);
    if (!m) return ignored('unknown email');
    if (`${m.return_path_subdomain}.${m.domain_name}`.toLowerCase() !== verp.host) return ignored('domain mismatch');
    if (!dsn) return ignored('not a delivery status notification');
    if (dsn.envelopeId && dsn.envelopeId.trim().toLowerCase() !== m.id) return ignored('envelope id mismatch');
    return applyDsn(c, m, dsn);
  });
}

async function applyDsn(c: pg.PoolClient, m: Message, dsn: Dsn): Promise<FeedbackResult> {
  const sentTo = await reportable(c, m);
  await providerEvent(c, m, 'dsn', { reporting_mta: dsn.reportingMta ?? null, envelope_id: dsn.envelopeId ?? null, recipients: dsn.recipients });
  let events = 0;
  for (const d of dsn.recipients) {
    const r = (d.originalRecipient && sentTo.get(d.originalRecipient)) || sentTo.get(d.finalRecipient);
    if (!r) continue;
    const data = { provider: 'mta', report: 'dsn', status: d.status, response: d.diagnostic ?? null, remote_mta: d.remoteMta ?? null, reporting_mta: dsn.reportingMta ?? null };
    if (d.action === 'delivered' || d.action === 'relayed' || d.action === 'expanded') {
      if (await seen(c, m, 'delivered', r.id, 'dsn')) continue;
      await event(c, m, 'delivered', r.id, data);
      await setRecipient(c, r, 'delivered');
    } else if (d.action === 'delayed') {
      if (await seen(c, m, 'deferred', r.id, 'dsn')) continue;
      // The MTA keeps retrying; the worker does not. The recipient stays `sent` and the message is not made
      // `deferred`: a deferred message without a retry row could be claimed and sent again (DD-12).
      await event(c, m, 'deferred', r.id, { ...data, type: 'soft' });
      await c.query("UPDATE flyttmail.recipients SET status = CASE WHEN status = 'pending' THEN 'sent' ELSE status END, last_event_at = now() WHERE id = $1", [r.id]);
    } else if (d.action === 'failed') {
      if (await seen(c, m, 'bounced', r.id, 'dsn')) continue;
      const permanent = d.status.startsWith('5');
      await event(c, m, 'bounced', r.id, { ...data, type: permanent ? 'hard' : 'soft' });
      await setRecipient(c, r, 'bounced');
      if (permanent) await suppress(c, m, r.email, 'hard_bounce');
    } else continue;
    events++;
  }
  await restate(c, m);
  return { outcome: 'processed', events };
}

/**
 * Record a complaint and suppress the address. The recipient is taken from Original-Rcpt-To, else from the original's
 * To/Cc, and must be one the message went to. Microsoft redacts recipients: a single-recipient message is still
 * attributed, and a multi-recipient one is recorded without a recipient (it counts toward the complaint rate of the
 * organization and of the IP it went out from, but nobody is suppressed).
 */
async function applyComplaint(pool: pg.Pool, arf: Arf, idHeaders?: string[]): Promise<FeedbackResult> {
  if (!COMPLAINT_TYPES.has(arf.feedbackType)) return ignored(`feedback type ${arf.feedbackType}`);
  const id = messageIdOf(arf, idHeaders);
  if (!id) return ignored('no FlyttMail email in the report');
  return transaction(pool, async (c) => {
    const m = await lockMessage(c, id);
    if (!m) return ignored('unknown email');
    if (!REPORTABLE.includes(m.message_status)) return ignored(`email not sent (${m.message_status})`);
    const sentTo = await reportable(c, m);
    let found = arf.originalRcptTo && sentTo.has(arf.originalRcptTo) ? [arf.originalRcptTo] : [];
    if (found.length === 0) found = [...new Set([...addresses(arf.original?.get('to')), ...addresses(arf.original?.get('cc'))])].filter((a) => sentTo.has(a));
    if (found.length === 0 && sentTo.size === 1) found = [...sentTo.keys()];

    await providerEvent(c, m, 'arf', { feedback_type: arf.feedbackType, user_agent: arf.userAgent ?? null, source_ip: arf.sourceIp ?? null, attributed: found.length });
    const data = { provider: 'mta', report: 'arf', feedback_type: arf.feedbackType, user_agent: arf.userAgent ?? null, source_ip: arf.sourceIp ?? null };
    let events = 0;
    if (found.length === 0) {
      if (!(await seen(c, m, 'complained', null, 'arf'))) {
        await event(c, m, 'complained', null, { ...data, recipient_unknown: true });
        events++;
      }
      await restate(c, m, true);
      return { outcome: 'processed', events };
    }
    for (const email of found) {
      const r = sentTo.get(email)!;
      if (await seen(c, m, 'complained', r.id, 'arf')) continue;
      await event(c, m, 'complained', r.id, data);
      await c.query("UPDATE flyttmail.recipients SET status = 'complained', last_event_at = now() WHERE id = $1", [r.id]);
      await suppress(c, m, r.email, 'complaint');
      events++;
    }
    await restate(c, m);
    return { outcome: 'processed', events };
  });
}
