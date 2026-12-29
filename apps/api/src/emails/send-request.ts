import { isPlatformHeader, mailBrand, type MailBrand } from '@flyttmail/shared-security';
import { UUID } from '../common/validate.ts';

// Validation of one SendEmailRequest (contract: components.schemas.SendEmailRequest), ported from
// prototype/src/services/emails.ts prepareEmail and tightened to the contract. Every problem is collected, so a
// client sees all of them at once; a batch prefixes each with its index.

export interface Address {
  name?: string;
  address: string;
}

export interface AttachmentInput {
  filename: string;
  content: Buffer;
  contentType: string;
  contentId: string | null;
}

export interface SendRequest {
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string | null;
  html: string | null;
  text: string | null;
  templateId: string | null;
  templateVersion: number | null;
  variables: Record<string, string | number | boolean | null>;
  headers: Record<string, string>;
  tags: { name: string; value: string }[];
  attachments: AttachmentInput[];
  /** Only a future time; a past or present one means "send now" (as the prototype). */
  scheduledAt: Date | null;
  stream: 'transactional' | 'marketing';
}

export interface Problem {
  field: string;
  message: string;
  index?: number;
}

export const MAX_RECIPIENTS = 50;
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_SCHEDULE_DAYS = 30;

const FIELDS = new Set(['from', 'to', 'cc', 'bcc', 'reply_to', 'subject', 'html', 'text', 'template_id', 'template_version', 'variables', 'headers', 'tags', 'attachments', 'scheduled_at', 'stream']);
// The contract's list, plus the headers FlyttMail itself adds on the way out (feedback loop, tracking, IP pool).
const FORBIDDEN_HEADERS = new Set(['from', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id', 'dkim-signature', 'return-path', 'content-type', 'mime-version', 'content-transfer-encoding', 'sender', 'feedback-id']);
const EMAIL = /^[^\s@<>()",;:]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const HEADER_NAME = /^[!-9;-~]{1,100}$/;
const TAG_PART = /^[A-Za-z0-9_-]{1,256}$/;
// Linear on purpose: a backtracking pattern overflows the stack on a 10 MB attachment.
const BASE64_CHARS = /^[A-Za-z0-9+/]*={0,2}$/;
const isBase64 = (s: string) => s.length % 4 === 0 && BASE64_CHARS.test(s);
const MIME_TYPE = /^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,126}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const LINE_BREAK = /[\r\n]/;

const isString = (v: unknown): v is string => typeof v === 'string';

export function parseAddress(input: string): Address | null {
  if (input.length < 3 || input.length > 998 || LINE_BREAK.test(input)) return null;
  const trimmed = input.trim();
  const m = trimmed.match(/^(.*)<([^<>]+)>$/);
  const name = m ? m[1].trim().replace(/^"|"$/g, '').trim() : undefined;
  const address = (m ? m[2] : trimmed).trim().toLowerCase();
  if (!EMAIL.test(address) || address.length > 254) return null;
  return name ? { name, address } : { address };
}

export const formatAddress = (a: Address) => (a.name ? `${a.name.replace(/[<>"]/g, '')} <${a.address}>` : a.address);
export const domainOf = (address: string) => address.slice(address.lastIndexOf('@') + 1);

/** Validates one request. Returns the problems, or the normalised request when there are none. */
export function parseSendRequest(body: unknown, now = new Date(), brand: MailBrand = mailBrand()): { request?: SendRequest; problems: Problem[] } {
  const problems: Problem[] = [];
  const bad = (field: string, message: string) => problems.push({ field, message });
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return { problems: [{ field: '(body)', message: 'must be a JSON object' }] };
  const b = body as Record<string, unknown>;
  for (const k of Object.keys(b)) if (!FIELDS.has(k)) bad(k, 'is not a known field');

  const addresses = (field: string, v: unknown, opts: { required?: boolean; single?: boolean; max: number }): Address[] => {
    if (v === undefined) {
      if (opts.required) bad(field, 'is required');
      return [];
    }
    const list = opts.single && isString(v) ? [v] : v;
    if (!Array.isArray(list)) return (bad(field, opts.single ? 'must be an address or a list of addresses' : 'must be a list of addresses'), []);
    if (opts.required && list.length === 0) bad(field, 'needs at least one address');
    if (list.length > opts.max) bad(field, `takes at most ${opts.max} addresses`);
    const out: Address[] = [];
    list.forEach((item, i) => {
      const a = isString(item) ? parseAddress(item) : null;
      if (!a) bad(`${field}[${i}]`, 'is not a valid email address');
      else out.push(a);
    });
    return out;
  };

  const from = b.from === undefined ? null : isString(b.from) ? parseAddress(b.from) : null;
  if (b.from === undefined) bad('from', 'is required');
  else if (!from) bad('from', 'is not a valid email address');
  const to = addresses('to', b.to, { required: true, single: true, max: MAX_RECIPIENTS });
  const cc = addresses('cc', b.cc, { max: MAX_RECIPIENTS });
  const bcc = addresses('bcc', b.bcc, { max: MAX_RECIPIENTS });
  const replyTo = addresses('reply_to', b.reply_to, { single: true, max: 10 });
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) bad('to', `to, cc and bcc together take at most ${MAX_RECIPIENTS} addresses`);

  const optionalString = (field: string, opts: { min?: number; max?: number; singleLine?: boolean } = {}): string | null => {
    const v = b[field];
    if (v === undefined) return null;
    if (!isString(v)) return (bad(field, 'must be a string'), null);
    if (opts.min !== undefined && v.length < opts.min) bad(field, 'must not be empty');
    if (opts.max !== undefined && v.length > opts.max) bad(field, `must be at most ${opts.max} characters`);
    if (opts.singleLine && LINE_BREAK.test(v)) bad(field, 'must not contain line breaks');
    return v;
  };
  const subject = optionalString('subject', { min: 1, max: 998, singleLine: true });
  const html = optionalString('html');
  const text = optionalString('text');

  let templateId: string | null = null;
  if (b.template_id !== undefined) {
    if (isString(b.template_id) && UUID.test(b.template_id)) templateId = b.template_id.toLowerCase();
    else bad('template_id', 'must be an id');
  }
  let templateVersion: number | null = null;
  if (b.template_version !== undefined) {
    if (Number.isInteger(b.template_version) && (b.template_version as number) >= 1) templateVersion = b.template_version as number;
    else bad('template_version', 'must be a whole number of at least 1');
    if (b.template_id === undefined) bad('template_version', 'needs template_id');
  }
  const variables: SendRequest['variables'] = {};
  if (b.variables !== undefined) {
    if (typeof b.variables !== 'object' || b.variables === null || Array.isArray(b.variables)) bad('variables', 'must be an object');
    else {
      for (const [k, v] of Object.entries(b.variables)) {
        if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) variables[k] = v as string | number | boolean | null;
        else bad(`variables.${k}`, 'must be a string, number, boolean or null');
      }
    }
    if (b.template_id === undefined) bad('variables', 'needs template_id');
  }
  // The contract's oneOf: a template, or a subject with html and/or text; never both.
  if (b.template_id !== undefined) {
    if (html !== null || text !== null) bad('template_id', 'cannot be combined with html or text');
  } else {
    if (b.subject === undefined) bad('subject', 'is required without template_id');
    if (b.html === undefined && b.text === undefined) bad('html', 'html or text is required without template_id');
  }

  const headers: Record<string, string> = {};
  if (b.headers !== undefined) {
    if (typeof b.headers !== 'object' || b.headers === null || Array.isArray(b.headers)) bad('headers', 'must be an object');
    else {
      const entries = Object.entries(b.headers);
      if (entries.length > 50) bad('headers', 'takes at most 50 headers');
      for (const [k, v] of entries) {
        if (!HEADER_NAME.test(k)) bad(`headers.${k}`, 'is not a valid header name');
        // The platform's own X-<prefix>-… headers too (FlyttMail's and HEADER_PREFIX's): X-…-Pool would choose the sending IP.
        else if (FORBIDDEN_HEADERS.has(k.toLowerCase()) || isPlatformHeader(k, brand)) bad(`headers.${k}`, 'is set by the platform and cannot be given');
        else if (!isString(v) || LINE_BREAK.test(v) || v.length > 998) bad(`headers.${k}`, 'must be a single-line string of at most 998 characters');
        else headers[k] = v;
      }
    }
  }

  const tags: SendRequest['tags'] = [];
  if (b.tags !== undefined) {
    if (!Array.isArray(b.tags)) bad('tags', 'must be a list');
    else {
      if (b.tags.length > 20) bad('tags', 'takes at most 20 tags');
      b.tags.forEach((t, i) => {
        const tag = t as Record<string, unknown>;
        const ok = typeof t === 'object' && t !== null && !Array.isArray(t) && Object.keys(tag).every((k) => k === 'name' || k === 'value');
        if (!ok || !isString(tag.name) || !isString(tag.value) || !TAG_PART.test(tag.name) || !TAG_PART.test(tag.value)) {
          bad(`tags[${i}]`, 'must be { name, value } of letters, digits, _ and -');
        } else tags.push({ name: tag.name, value: tag.value });
      });
    }
  }

  const attachments: AttachmentInput[] = [];
  if (b.attachments !== undefined) {
    if (!Array.isArray(b.attachments)) bad('attachments', 'must be a list');
    else {
      if (b.attachments.length > 20) bad('attachments', 'takes at most 20 attachments');
      let bytes = 0;
      b.attachments.forEach((raw, i) => {
        const f = `attachments[${i}]`;
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return void bad(f, 'must be an object');
        const a = raw as Record<string, unknown>;
        for (const k of Object.keys(a)) if (!['filename', 'content', 'content_type', 'content_id'].includes(k)) bad(`${f}.${k}`, 'is not a known field');
        const filename = a.filename;
        if (!isString(filename) || filename.length < 1 || filename.length > 255 || LINE_BREAK.test(filename) || /[\\/\0]/.test(filename)) bad(`${f}.filename`, 'must be a file name of 1 to 255 characters');
        if (!isString(a.content) || !isBase64(a.content)) return void bad(`${f}.content`, 'must be base64');
        if (a.content_type !== undefined && (!isString(a.content_type) || !MIME_TYPE.test(a.content_type))) bad(`${f}.content_type`, 'must be a MIME type');
        if (a.content_id !== undefined && (!isString(a.content_id) || !/^[!-~]{1,200}$/.test(a.content_id) || /[<>]/.test(a.content_id))) bad(`${f}.content_id`, 'must be printable text of at most 200 characters');
        const content = Buffer.from(a.content, 'base64');
        bytes += content.length;
        if (isString(filename)) {
          attachments.push({ filename, content, contentType: (a.content_type as string | undefined) ?? 'application/octet-stream', contentId: (a.content_id as string | undefined) ?? null });
        }
      });
      if (bytes > MAX_ATTACHMENT_BYTES) bad('attachments', `together exceed ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
    }
  }

  let scheduledAt: Date | null = null;
  if (b.scheduled_at !== undefined) {
    const t = isString(b.scheduled_at) && DATE_TIME.test(b.scheduled_at) ? new Date(b.scheduled_at) : null;
    if (!t || Number.isNaN(t.getTime())) bad('scheduled_at', 'must be an ISO 8601 date-time with a time zone');
    else if (t.getTime() - now.getTime() > MAX_SCHEDULE_DAYS * 86_400_000) bad('scheduled_at', `must be at most ${MAX_SCHEDULE_DAYS} days ahead`);
    else if (t.getTime() > now.getTime()) scheduledAt = t;
  }

  let stream: SendRequest['stream'] = 'transactional';
  if (b.stream !== undefined) {
    if (b.stream === 'transactional' || b.stream === 'marketing') stream = b.stream;
    else bad('stream', 'must be transactional or marketing');
  }

  if (problems.length > 0) return { problems };
  return {
    problems,
    request: { from: from!, to, cc, bcc, replyTo, subject, html, text, templateId, templateVersion, variables, headers, tags, attachments, scheduledAt, stream },
  };
}

/** JSON with sorted keys: the same request always hashes the same (idempotency). */
export function canonicalJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson((v as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(v);
}
