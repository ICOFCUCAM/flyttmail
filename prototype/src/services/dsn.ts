// Feedback from FlyttMail's own MTA: delivery status notifications (RFC 3464) here, and
// complaint reports (ARF, RFC 5965) in arf.ts.
//
// Postfix on the MTA hosts sends DSNs to the VERP return path bounce+<email id>@bounces.<domain>
// and pipes every such message to POST /feedback/mta/:token. They come from two places:
//   - Postfix itself (the app asked for NOTIFY=SUCCESS,FAILURE,DELAY): "relayed"/"delivered",
//     "delayed" and "failed" after a remote 5xx or after the queue lifetime ran out;
//   - remote servers that accepted the message and bounced it later (asynchronous bounces).
import type { DB } from '../db.ts';
import { recordEvent, type EventType } from './events.ts';
import { suppress } from './suppressions.ts';
import { findPart, parseMessage, fields, address } from '../lib/mime.ts';
import { applyComplaint, parseArf } from './arf.ts';

export interface DsnRecipient {
  finalRecipient: string;
  originalRecipient?: string;
  action: string;
  status: string;
  diagnostic?: string;
  remoteMta?: string;
}

export interface Dsn {
  envelopeId?: string;
  reportingMta?: string;
  recipients: DsnRecipient[];
}

/** Parse an RFC 3464 report. Returns undefined when the message is not a DSN. */
export function parseDsn(raw: string): Dsn | undefined {
  const status = findPart(parseMessage(raw), /^message\/(global-)?delivery-status/);
  if (!status) return undefined;
  const blocks = status.split(/\r?\n\s*\r?\n/).map((b) => b.trim()).filter(Boolean);
  if (blocks.length === 0) return undefined;
  const perMessage = fields(blocks[0]);
  const recipients: DsnRecipient[] = [];
  for (const b of blocks.slice(1)) {
    const f = fields(b);
    const finalRecipient = address(f.get('final-recipient'));
    const action = f.get('action')?.toLowerCase();
    if (!finalRecipient || !action) continue;
    recipients.push({
      finalRecipient,
      originalRecipient: address(f.get('original-recipient')),
      action,
      status: f.get('status')?.split(/\s/)[0] ?? '',
      diagnostic: f.get('diagnostic-code'),
      remoteMta: f.get('remote-mta'),
    });
  }
  return { envelopeId: perMessage.get('original-envelope-id'), reportingMta: perMessage.get('reporting-mta'), recipients };
}

/** bounce+<email id>@bounces.<domain> → { emailId, domain } */
export function parseVerp(rcpt: string): { emailId: string; domain: string } | undefined {
  // Email ids are case-sensitive (base64url); only the domain is case-folded.
  const m = rcpt.trim().match(/^bounce\+(em_[A-Za-z0-9_-]+)@bounces\.([A-Za-z0-9.-]+)$/i);
  return m ? { emailId: m[1], domain: m[2].toLowerCase() } : undefined;
}

export type FeedbackOutcome = 'processed' | 'ignored';

/**
 * Apply one DSN to the email it belongs to. The email is found from the VERP recipient, and the
 * report must agree with it (same sending domain; envelope id, if present, equal to the email id;
 * every reported recipient one the email was sent to), so a forged report about someone else's
 * message is ignored. Repeated reports (Postfix retries a pipe that timed out) add nothing.
 */
export function applyMtaFeedback(db: DB, verpRecipient: string, raw: string): { outcome: FeedbackOutcome; reason?: string; events: number } {
  // Complaint reports (ARF) arrive at fbl@<MTA host>, and occasionally at a return path.
  const arf = parseArf(raw);
  if (arf) return applyComplaint(db, arf);
  const verp = parseVerp(verpRecipient);
  if (!verp) return { outcome: 'ignored', reason: 'not a FlyttMail return path', events: 0 };
  type Row = { id: string; account_id: string; status: string; to_json: string; cc_json: string | null; bcc_json: string | null; domain: string | null };
  const select = 'SELECT e.id, e.account_id, e.status, e.to_json, e.cc_json, e.bcc_json, d.name AS domain FROM emails e LEFT JOIN domains d ON d.id = e.domain_id';
  // Some remote servers lower-case the address they bounce to; accept that only when it is unambiguous.
  let email = db.prepare(`${select} WHERE e.id = ?`).get(verp.emailId) as Row | undefined;
  if (!email) {
    const folded = db.prepare(`${select} WHERE lower(e.id) = lower(?) LIMIT 2`).all(verp.emailId) as Row[];
    if (folded.length === 1) email = folded[0];
  }
  if (!email) return { outcome: 'ignored', reason: 'unknown email', events: 0 };
  if (email.domain?.toLowerCase() !== verp.domain) return { outcome: 'ignored', reason: 'domain mismatch', events: 0 };
  const dsn = parseDsn(raw);
  if (!dsn) return { outcome: 'ignored', reason: 'not a delivery status notification', events: 0 };
  if (dsn.envelopeId && dsn.envelopeId.toLowerCase() !== email.id.toLowerCase()) return { outcome: 'ignored', reason: 'envelope id mismatch', events: 0 };

  const sentTo = new Set(
    [email.to_json, email.cc_json, email.bcc_json]
      .flatMap((j) => (j ? (JSON.parse(j) as { address: string }[]) : []))
      .map((a) => a.address.toLowerCase()),
  );
  const seen = db.prepare('SELECT 1 FROM email_events WHERE email_id = ? AND type = ? AND recipient = ? LIMIT 1');
  let events = 0;
  const record = (type: EventType, recipient: string, data: Record<string, unknown>) => {
    if (seen.get(email.id, type, recipient)) return;
    recordEvent(db, email.account_id, email.id, type, recipient, { provider: 'mta', ...data });
    events++;
  };

  for (const r of dsn.recipients) {
    const recipient = r.originalRecipient && sentTo.has(r.originalRecipient) ? r.originalRecipient : r.finalRecipient;
    if (!sentTo.has(recipient)) continue;
    const data = { status: r.status, response: r.diagnostic, remote_mta: r.remoteMta, reporting_mta: dsn.reportingMta };
    if (r.action === 'delivered' || r.action === 'relayed' || r.action === 'expanded') {
      record('email.delivered', recipient, data);
    } else if (r.action === 'delayed') {
      record('email.delivery_delayed', recipient, { ...data, type: 'soft' });
    } else if (r.action === 'failed') {
      const permanent = r.status.startsWith('5');
      record('email.bounced', recipient, { ...data, type: permanent ? 'hard' : 'soft' });
      if (permanent) suppress(db, email.account_id, recipient, 'bounce', r.diagnostic);
    }
  }

  // Status from each recipient's latest outcome: a remote server can accept ("relayed") and bounce later.
  const latest = new Map<string, string>();
  for (const e of db
    .prepare("SELECT type, recipient FROM email_events WHERE email_id = ? AND type IN ('email.delivered','email.bounced') ORDER BY rowid")
    .all(email.id) as { type: string; recipient: string }[]) latest.set(e.recipient, e.type);
  const outcomes = [...latest.values()];
  const next = outcomes.includes('email.delivered') ? 'delivered' : outcomes.length >= sentTo.size ? 'bounced' : null;
  if (next) db.prepare("UPDATE emails SET status = ? WHERE id = ? AND status IN ('sent','delivery_delayed','delivered','bounced')").run(next, email.id);
  return { outcome: 'processed', events };
}
