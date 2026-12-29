/**
 * The names FlyttMail's own headers carry on outgoing mail, so a self-hosted installation can send under its own
 * name (white label). One setting, HEADER_PREFIX, names `X-<prefix>-Id` (the email's id, which bounce and complaint
 * handling read back) and `X-<prefix>-Pool` (the sending IP pool, for the MTA only; removed before delivery).
 * FEEDBACK_ID_SENDER is the last field of `Feedback-ID` (Gmail Postmaster Tools); by default the prefix in lower case.
 *
 * The FlyttMail names stay reserved and recognised whatever the prefix: mail sent before a rename still has them,
 * and no customer may set a header the platform reads (a customer's `X-…-Pool` would choose the sending IP).
 */
export interface MailBrand {
  prefix: string;
  idHeader: string;
  poolHeader: string;
  feedbackSender: string;
}

export const DEFAULT_HEADER_PREFIX = 'Flyttmail';
const PREFIX = /^[A-Za-z][A-Za-z0-9]{0,30}$/;
const SENDER = /^[A-Za-z0-9._-]{1,40}$/;

export function mailBrand(prefix: string = DEFAULT_HEADER_PREFIX, feedbackSender?: string): MailBrand {
  if (!PREFIX.test(prefix)) throw new Error('HEADER_PREFIX must be 1 to 31 letters and digits, starting with a letter (it becomes X-<prefix>-Id)');
  const sender = feedbackSender ?? prefix.toLowerCase();
  if (!SENDER.test(sender)) throw new Error('FEEDBACK_ID_SENDER must be 1 to 40 letters, digits, ".", "_" or "-" (no ":")');
  return { prefix, idHeader: `X-${prefix}-Id`, poolHeader: `X-${prefix}-Pool`, feedbackSender: sender };
}

/** From the environment: HEADER_PREFIX and FEEDBACK_ID_SENDER, both optional. */
export const mailBrandFromEnv = (env: Record<string, string | undefined>) => mailBrand(env.HEADER_PREFIX || undefined, env.FEEDBACK_ID_SENDER || undefined);

/** The header names that carry an email's id, the configured one first: what bounce and complaint handling read. */
export function idHeaderNames(brand: MailBrand): string[] {
  return [...new Set([brand.idHeader.toLowerCase(), `x-${DEFAULT_HEADER_PREFIX.toLowerCase()}-id`])];
}

/** Whether a customer-given header is one the platform sets or reads: any `X-<prefix>-…`, configured or FlyttMail's. */
export function isPlatformHeader(name: string, brand: MailBrand): boolean {
  const n = name.toLowerCase();
  return n.startsWith(`x-${brand.prefix.toLowerCase()}-`) || n.startsWith(`x-${DEFAULT_HEADER_PREFIX.toLowerCase()}-`);
}
