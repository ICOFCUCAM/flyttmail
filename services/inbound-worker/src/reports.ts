// Delivery status notifications (RFC 3464) and complaint reports (ARF, RFC 5965), parsed as the prototype does
// (prototype/src/services/dsn.ts, arf.ts). Message ids on the new stack are UUIDs (lower-cased here: some remote
// servers change the case of the address they bounce to, and a UUID does not depend on it).
import { address, fields, findPart, parseMessage } from './mime.ts';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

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
  const perMessage = fields(blocks[0]!);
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

/** bounce+<message id>@<return-path subdomain>.<domain> → { messageId, host } (both lower-case). */
export function parseVerp(rcpt: string): { messageId: string; host: string } | undefined {
  const m = rcpt.trim().match(new RegExp(`^bounce\\+(${UUID})@([A-Za-z0-9.-]+)$`));
  return m ? { messageId: m[1]!.toLowerCase(), host: m[2]!.toLowerCase() } : undefined;
}

/** Feedback types that mean "the recipient did not want this" (RFC 5965 §7.3). */
export const COMPLAINT_TYPES = new Set(['abuse', 'fraud', 'virus', 'other']);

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
export function addresses(header: string | undefined): string[] {
  return [...(header ?? '').matchAll(/[A-Za-z0-9._%+'-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g)].map((m) => m[0].toLowerCase());
}

/**
 * The message a complaint is about: the id header (the configured `X-<prefix>-Id`, then FlyttMail's own, for mail
 * sent before a rename), else Message-ID <id@domain>, else the VERP sender.
 */
export function messageIdOf(arf: Arf, idHeaders: string[] = ['x-flyttmail-id']): string | undefined {
  const h = arf.original;
  for (const name of idHeaders) {
    const header = h?.get(name.toLowerCase())?.trim();
    if (header && new RegExp(`^${UUID}$`).test(header)) return header.toLowerCase();
  }
  const mid = h?.get('message-id')?.match(new RegExp(`^<?(${UUID})@`))?.[1];
  if (mid) return mid.toLowerCase();
  const verp = (arf.originalMailFrom ?? h?.get('return-path') ?? '').match(new RegExp(`bounce\\+(${UUID})@`))?.[1];
  return verp?.toLowerCase();
}
