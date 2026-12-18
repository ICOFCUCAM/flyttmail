// Complaint feedback loops (ARF, RFC 5965) from mailbox providers.
//
// Yahoo (Complaint Feedback Loop) and Microsoft (JMRP), among others, send one report per "this
// is spam" click to an address FlyttMail registers with them: fbl@<MTA host>. Postfix pipes those
// to POST /feedback/mta/:token like bounces (infrastructure/mta). Each report carries a copy of the
// original message (or its headers); the email is found from its X-Flyttmail-Id or Message-ID
// header. Gmail sends no per-message reports: it shows complaint rates per Feedback-ID header in
// Postmaster Tools, which the worker sets on every message.
import type { DB } from '../db.ts';
import { recordEvent } from './events.ts';
import { suppress } from './suppressions.ts';
import { findPart, parseMessage, fields, address } from '../lib/mime.ts';

/** Feedback types that mean "the recipient did not want this" (RFC 5965 §7.3). */
const COMPLAINT_TYPES = new Set(['abuse', 'fraud', 'virus', 'other']);

export interface Arf {
  feedbackType: string;
  userAgent?: string;
  originalRcptTo?: string;
  originalMailFrom?: string;
  sourceIp?: string;
  /** Headers of the reported message, if the report included them. */
  original?: Map<string, string>;
}

/** Parse an ARF report; undefined when the message is not one. */
export function parseArf(raw: string): Arf | undefined {
  const top = parseMessage(raw);
  const report = findPart(top, /^message\/feedback-report/);
  if (report === undefined) return undefined;
  const f = fields(report);
  const feedbackType = f.get('feedback-type')?.toLowerCase();
  if (!feedbackType) return undefined;
  const originalRaw = findPart(top, /^(message\/rfc822|text\/rfc822-headers|message\/rfc822-headers)/);
  return {
    feedbackType,
    userAgent: f.get('user-agent'),
    originalRcptTo: address(f.get('original-rcpt-to')),
    originalMailFrom: address(f.get('original-mail-from')),
    sourceIp: f.get('source-ip'),
    original: originalRaw !== undefined ? parseMessage(originalRaw).headers : undefined,
  };
}

/** Addresses in a To/Cc header value: "A <a@x>, b@y" → ["a@x", "b@y"]. */
function addresses(header: string | undefined): string[] {
  return [...(header ?? '').matchAll(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)].map((m) => m[0].toLowerCase());
}

/** The FlyttMail email id a report is about, from the original's headers or the VERP sender. */
function emailIdOf(arf: Arf): string | undefined {
  const h = arf.original;
  const header = h?.get('x-flyttmail-id')?.trim();
  if (header && /^em_[A-Za-z0-9_-]+$/.test(header)) return header;
  const mid = h?.get('message-id')?.match(/<?(em_[A-Za-z0-9_-]+)@/)?.[1];
  if (mid) return mid;
  const verp = (arf.originalMailFrom ?? h?.get('return-path') ?? '').match(/bounce\+(em_[A-Za-z0-9_-]+)@/i)?.[1];
  return verp;
}

/**
 * Record a complaint and suppress the address. The recipient is taken from Original-Rcpt-To, else
 * from the original's To/Cc, and must be one the email was sent to. Microsoft redacts recipients;
 * then a single-recipient email is still attributed, and a multi-recipient one is recorded without
 * a recipient (it counts toward the account's complaint rate, but nobody is suppressed).
 */
export function applyComplaint(db: DB, arf: Arf): { outcome: 'processed' | 'ignored'; reason?: string; events: number } {
  if (!COMPLAINT_TYPES.has(arf.feedbackType)) return { outcome: 'ignored', reason: `feedback type ${arf.feedbackType}`, events: 0 };
  const id = emailIdOf(arf);
  if (!id) return { outcome: 'ignored', reason: 'no FlyttMail email in the report', events: 0 };
  const email = db.prepare('SELECT id, account_id, to_json, cc_json, bcc_json FROM emails WHERE id = ?').get(id) as
    | { id: string; account_id: string; to_json: string; cc_json: string | null; bcc_json: string | null }
    | undefined;
  if (!email) return { outcome: 'ignored', reason: 'unknown email', events: 0 };

  const sentTo = new Set(
    [email.to_json, email.cc_json, email.bcc_json]
      .flatMap((j) => (j ? (JSON.parse(j) as { address: string }[]) : []))
      .map((a) => a.address.toLowerCase()),
  );
  let recipients = arf.originalRcptTo && sentTo.has(arf.originalRcptTo) ? [arf.originalRcptTo] : [];
  if (recipients.length === 0) recipients = [...new Set([...addresses(arf.original?.get('to')), ...addresses(arf.original?.get('cc'))])].filter((a) => sentTo.has(a));
  if (recipients.length === 0 && sentTo.size === 1) recipients = [...sentTo];

  const data = { provider: 'mta', feedback_type: arf.feedbackType, user_agent: arf.userAgent, source_ip: arf.sourceIp };
  let events = 0;
  if (recipients.length === 0) {
    const seen = db.prepare("SELECT 1 FROM email_events WHERE email_id = ? AND type = 'email.complained' AND recipient IS NULL LIMIT 1").get(email.id);
    if (!seen) {
      recordEvent(db, email.account_id, email.id, 'email.complained', null, { ...data, recipient_unknown: true });
      events++;
    }
    return { outcome: 'processed', events };
  }
  const seen = db.prepare("SELECT 1 FROM email_events WHERE email_id = ? AND type = 'email.complained' AND recipient = ? LIMIT 1");
  for (const r of recipients) {
    if (seen.get(email.id, r)) continue;
    recordEvent(db, email.account_id, email.id, 'email.complained', r, data);
    suppress(db, email.account_id, r, 'complaint');
    events++;
  }
  return { outcome: 'processed', events };
}
