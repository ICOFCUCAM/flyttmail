// Email engine: validation, templates, quotas and idempotency on the way in.
import type { DB } from '../db.ts';
import type { Config } from '../config.ts';
import { MAX_RECIPIENTS_PER_EMAIL, PLANS } from '../config.ts';
import {
  ApiError,
  type Address,
  domainOf,
  monthStart,
  newId,
  now,
  parseAddress,
  parseJson,
  toArray,
  today,
} from '../lib/util.ts';
import { findSendingDomain } from './domains.ts';
import { getTemplate, getTemplateVersion, renderTemplate, type Vars } from './templates.ts';
import { recordEvent } from './events.ts';
import { screenContent } from './security.ts';

export interface Attachment {
  filename: string;
  content: string; // base64
  content_type?: string;
}

export interface SendEmailInput {
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  reply_to?: string | string[];
  subject?: string;
  html?: string;
  text?: string;
  template?: { id: string; version?: number; variables?: Vars };
  headers?: Record<string, string>;
  tags?: { name: string; value: string }[];
  attachments?: Attachment[];
  scheduled_at?: string;
}

export interface EmailRow {
  id: string;
  account_id: string;
  domain_id: string | null;
  broadcast_id: string | null;
  contact_id: string | null;
  from_addr: string;
  to_json: string;
  cc_json: string;
  bcc_json: string;
  reply_to_json: string;
  subject: string;
  html: string | null;
  text: string | null;
  headers_json: string;
  tags_json: string;
  attachments_json: string;
  status: string;
  scheduled_at: string | null;
  next_attempt_at: string;
  attempts: number;
  pending_recipients_json: string | null;
  last_error: string | null;
  message_id: string | null;
  provider: string | null;
  ip_pool: string | null;
  idempotency_key: string | null;
  created_at: string;
  sent_at: string | null;
}

const MAX_RECIPIENTS = MAX_RECIPIENTS_PER_EMAIL;
const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const FORBIDDEN_HEADERS = new Set(['from', 'to', 'cc', 'bcc', 'subject', 'date', 'message-id', 'dkim-signature', 'return-path', 'content-type', 'mime-version', 'feedback-id', 'x-flyttmail-id', 'x-flyttmail-pool']);

export function publicEmail(e: EmailRow) {
  return {
    id: e.id,
    from: e.from_addr,
    to: parseJson<Address[]>(e.to_json, []).map((a) => a.address),
    cc: parseJson<Address[]>(e.cc_json, []).map((a) => a.address),
    bcc: parseJson<Address[]>(e.bcc_json, []).map((a) => a.address),
    subject: e.subject,
    status: e.status,
    tags: parseJson(e.tags_json, []),
    scheduled_at: e.scheduled_at,
    attempts: e.attempts,
    last_error: e.last_error,
    provider: e.provider,
    message_id: e.message_id,
    broadcast_id: e.broadcast_id,
    created_at: e.created_at,
    sent_at: e.sent_at,
  };
}

export function usageFor(db: DB, accountId: string) {
  const month = db
    .prepare('SELECT COALESCE(SUM(emails), 0) AS n FROM usage_daily WHERE account_id = ? AND day >= ?')
    .get(accountId, monthStart()) as { n: number };
  const day = db.prepare('SELECT COALESCE(emails, 0) AS n FROM usage_daily WHERE account_id = ? AND day = ?').get(accountId, today()) as
    | { n: number }
    | undefined;
  return { month: month.n, day: day?.n ?? 0 };
}

/** Reserve quota for n emails or throw 429. Call inside the same transaction as the inserts. */
export function reserveQuota(db: DB, accountId: string, plan: string, n: number): void {
  const limits = PLANS[plan] ?? PLANS.starter;
  const used = usageFor(db, accountId);
  if (used.day + n > limits.dailyEmails) throw new ApiError(429, 'daily_quota_exceeded', `Daily limit of ${limits.dailyEmails} emails reached`);
  if (used.month + n > limits.monthlyEmails) throw new ApiError(429, 'monthly_quota_exceeded', `Monthly limit of ${limits.monthlyEmails} emails reached`);
  db.prepare(
    `INSERT INTO usage_daily (account_id, day, emails) VALUES (?,?,?)
     ON CONFLICT(account_id, day) DO UPDATE SET emails = emails + excluded.emails`,
  ).run(accountId, today(), n);
}

function addresses(v: string | string[] | undefined): Address[] {
  return toArray(v).map(parseAddress);
}

export interface PreparedEmail {
  id: string;
  domainId: string | null;
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo: Address[];
  subject: string;
  html: string | null;
  text: string | null;
  headers: Record<string, string>;
  tags: { name: string; value: string }[];
  attachments: Attachment[];
  scheduledAt: string | null;
}

/** Validate and normalise a send request; resolves templates. Does not touch the queue. */
export function prepareEmail(db: DB, config: Config, accountId: string, input: SendEmailInput, restrictDomainId?: string | null): PreparedEmail {
  if (!input || typeof input !== 'object') throw new ApiError(422, 'validation_error', 'Body must be a JSON object');
  if (!input.from) throw new ApiError(422, 'validation_error', '`from` is required');
  const from = parseAddress(input.from);
  const to = addresses(input.to);
  const cc = addresses(input.cc);
  const bcc = addresses(input.bcc);
  const replyTo = addresses(input.reply_to);
  if (to.length === 0) throw new ApiError(422, 'validation_error', '`to` needs at least one recipient');
  if (to.length + cc.length + bcc.length > MAX_RECIPIENTS) throw new ApiError(422, 'validation_error', `At most ${MAX_RECIPIENTS} recipients per email`);

  const domain = findSendingDomain(db, accountId, domainOf(from.address));
  if (!domain && !config.allowUnverifiedDomains) {
    throw new ApiError(403, 'domain_not_found', `Add and verify ${domainOf(from.address)} before sending from it`);
  }
  if (domain && domain.status !== 'verified' && !config.allowUnverifiedDomains) {
    throw new ApiError(403, 'domain_not_verified', `Domain ${domain.name} is not verified yet`);
  }
  if (restrictDomainId && domain?.id !== restrictDomainId) {
    throw new ApiError(403, 'forbidden', 'This API key may only send from its own domain');
  }

  let subject = input.subject ?? '';
  let html = input.html ?? null;
  let text = input.text ?? null;
  if (input.template) {
    const tpl = getTemplate(db, accountId, input.template.id);
    const source = input.template.version ? getTemplateVersion(db, tpl.id, input.template.version) : tpl;
    const rendered = renderTemplate(source, input.template.variables ?? {});
    subject = input.subject ?? rendered.subject;
    html = rendered.html;
    text = rendered.text;
  }
  if (!subject) throw new ApiError(422, 'validation_error', '`subject` is required');
  if (!html && !text) throw new ApiError(422, 'validation_error', 'Provide `html`, `text` or `template`');

  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) {
    if (FORBIDDEN_HEADERS.has(k.toLowerCase())) throw new ApiError(422, 'validation_error', `Header ${k} cannot be set`);
    if (/[\r\n]/.test(k) || /[\r\n]/.test(String(v))) throw new ApiError(422, 'validation_error', 'Headers may not contain line breaks');
    headers[k] = String(v);
  }

  const attachments = input.attachments ?? [];
  let bytes = 0;
  for (const a of attachments) {
    if (!a.filename || typeof a.content !== 'string') throw new ApiError(422, 'validation_error', 'Attachments need filename and base64 content');
    bytes += Buffer.byteLength(a.content, 'base64');
  }
  if (bytes > MAX_ATTACHMENT_BYTES) throw new ApiError(422, 'validation_error', 'Attachments exceed 10 MB');

  let scheduledAt: string | null = null;
  if (input.scheduled_at) {
    const t = new Date(input.scheduled_at);
    if (Number.isNaN(t.getTime())) throw new ApiError(422, 'validation_error', '`scheduled_at` must be an ISO 8601 timestamp');
    if (t.getTime() - Date.now() > 30 * 86400_000) throw new ApiError(422, 'validation_error', 'Emails can be scheduled at most 30 days ahead');
    if (t.getTime() > Date.now()) scheduledAt = t.toISOString();
  }

  const prepared: PreparedEmail = {
    id: newId('em'),
    domainId: domain?.id ?? null,
    from,
    to,
    cc,
    bcc,
    replyTo,
    subject,
    html,
    text,
    headers,
    tags: (input.tags ?? []).map((t) => ({ name: String(t.name), value: String(t.value) })),
    attachments,
    scheduledAt,
  };
  screenContent(config, accountId, db, prepared);
  return prepared;
}

export function insertEmail(
  db: DB,
  accountId: string,
  p: PreparedEmail,
  extra: { idempotencyKey?: string | null; broadcastId?: string | null; contactId?: string | null } = {},
): void {
  const ts = now();
  const status = p.scheduledAt ? 'scheduled' : 'queued';
  db.prepare(
    `INSERT INTO emails (id, account_id, domain_id, broadcast_id, contact_id, from_addr, to_json, cc_json, bcc_json, reply_to_json,
       subject, html, text, headers_json, tags_json, attachments_json, status, scheduled_at, next_attempt_at, idempotency_key, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    p.id,
    accountId,
    p.domainId,
    extra.broadcastId ?? null,
    extra.contactId ?? null,
    p.from.name ? `${p.from.name} <${p.from.address}>` : p.from.address,
    JSON.stringify(p.to),
    JSON.stringify(p.cc),
    JSON.stringify(p.bcc),
    JSON.stringify(p.replyTo),
    p.subject,
    p.html,
    p.text,
    JSON.stringify(p.headers),
    JSON.stringify(p.tags),
    JSON.stringify(p.attachments),
    status,
    p.scheduledAt,
    p.scheduledAt ?? ts,
    extra.idempotencyKey ?? null,
    ts,
  );
  recordEvent(db, accountId, p.id, p.scheduledAt ? 'email.scheduled' : 'email.queued', null, p.scheduledAt ? { scheduled_at: p.scheduledAt } : {});
}

export function getEmail(db: DB, accountId: string, id: string): EmailRow {
  const row = db.prepare('SELECT * FROM emails WHERE account_id = ? AND id = ?').get(accountId, id) as EmailRow | undefined;
  if (!row) throw new ApiError(404, 'not_found', `Email ${id} not found`);
  return row;
}

export function findByIdempotencyKey(db: DB, accountId: string, key: string): EmailRow | undefined {
  return db.prepare('SELECT * FROM emails WHERE account_id = ? AND idempotency_key = ?').get(accountId, key) as EmailRow | undefined;
}
