import { createHash } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import type { AuthContext } from '../auth/auth.ts';
import { ApiError, notFound, validationFailed } from '../common/errors.ts';
import { uuidv7 } from '../common/ids.ts';
import { securityEvent } from '../common/security-events.ts';
import { objectBody, pageQuery, UUID } from '../common/validate.ts';
import type { ApiConfig } from '../config.ts';
import { contentKey, type ContentStore } from '@flyttmail/content-store';
import { CONFIG, Database } from '../database.ts';
import { QuotaService } from '../quota/quota.service.ts';
import { screenContent } from './screening.ts';
import { canonicalJson, domainOf, formatAddress, MAX_SCHEDULE_DAYS, parseSendRequest, type Address, type Problem, type SendRequest } from './send-request.ts';
import { render } from './template-render.ts';

export const CONTENT_STORE = Symbol('CONTENT_STORE');

export const MAX_BATCH = 100;
const IDEMPOTENCY_KEY = /^[\x21-\x7E]{1,256}$/;
const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i;
const TAG_FILTER = /^([A-Za-z0-9_-]{1,256}):([A-Za-z0-9_-]{0,256})$/;
/** The contract's event types (EmailEventType) as stored in email_events.type: a deferral is delivery_delayed. */
const EVENT_TYPES: Record<string, string> = Object.fromEntries(
  ['accepted', 'scheduled', 'queued', 'sent', 'delivered', 'deferred', 'delivery_uncertain', 'bounced', 'complained', 'failed', 'suppressed', 'canceled', 'opened', 'clicked'].map((t) => [
    `email.${t === 'deferred' ? 'delivery_delayed' : t}`,
    t,
  ]),
);
const contractEventType = (stored: string) => `email.${stored === 'deferred' ? 'delivery_delayed' : stored}`;

/** A text filter of 3 to 320 characters (an email address); undefined when absent. */
function addressFilter(query: Record<string, unknown>, field: string, problems: Problem[]): string | undefined {
  const v = query[field];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length < 3 || v.length > 320) problems.push({ field, message: 'must be an address of 3 to 320 characters' });
  return typeof v === 'string' ? v : undefined;
}

/** An ISO 8601 date-time with a time zone; undefined when absent. */
function dateFilter(query: Record<string, unknown>, field: string, problems: Problem[]): Date | undefined {
  const v = query[field];
  if (v === undefined) return undefined;
  const at = typeof v === 'string' && ISO_DATE_TIME.test(v) ? new Date(v) : null;
  if (!at || Number.isNaN(at.getTime())) {
    problems.push({ field, message: 'must be an ISO 8601 date-time with a time zone' });
    return undefined;
  }
  return at;
}

/** A LIKE pattern matching `text` anywhere, its own %, _ and \ taken literally. */
const containsPattern = (text: string) => `%${text.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;

const MESSAGE_STATUSES = ['accepted', 'queued', 'scheduled', 'sending', 'deferred', 'delivery_uncertain', 'sent', 'delivered', 'bounced', 'complained', 'failed', 'suppressed', 'canceled'];

/** An email ready to persist: validated, its domain resolved, its template rendered, its content screened. */
interface Prepared {
  id: string;
  request: SendRequest;
  domain: { id: string; name: string };
  subject: string;
  html: string | null;
  text: string | null;
  templateVersion: number | null;
  signals: { type: string; details: Record<string, unknown> }[];
}

export interface SendResult {
  status: 200 | 202;
  body: unknown;
  replayed: boolean;
}

type Accepted = { object: 'email'; id: string; status: string; scheduled_at: string | null };

const accepted = (id: string, status: string, scheduledAt: Date | string | null): Accepted => ({
  object: 'email',
  id,
  status,
  scheduled_at: scheduledAt === null ? null : new Date(scheduledAt).toISOString(),
});

/** One failing email of a request: its index (in a batch) goes into every detail. */
function failure(status: number, code: 'forbidden' | 'validation_failed', message: string, index: number | undefined, detail: Record<string, unknown>) {
  return new ApiError(status, code, message, [{ ...(index === undefined ? {} : { index }), ...detail }]);
}

/**
 * The send path of architecture spec §4: validate → resolve tenant, domain, policy and template → screen →
 * write content → one transaction (idempotency key, quota, message, recipients, attachments, events, outbox) →
 * 202 after commit. Delivery is the workers' (WPs 1.5, 1.9): this service only accepts.
 */
@Injectable()
export class EmailsService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(QuotaService) private readonly quota: QuotaService,
    @Inject(CONFIG) private readonly config: ApiConfig,
    @Inject(CONTENT_STORE) private readonly store: ContentStore,
  ) {}

  async send(auth: AuthContext, body: unknown, idempotencyKey: string | undefined, batch: boolean): Promise<SendResult> {
    if (idempotencyKey !== undefined && !IDEMPOTENCY_KEY.test(idempotencyKey)) {
      throw validationFailed([{ field: 'Idempotency-Key', message: 'must be 1 to 256 printable ASCII characters' }]);
    }
    const items = batch ? body : [body];
    if (batch && (!Array.isArray(body) || body.length < 1 || body.length > MAX_BATCH)) {
      throw validationFailed([{ field: '(body)', message: `must be a list of 1 to ${MAX_BATCH} emails` }]);
    }
    const requests: SendRequest[] = [];
    const problems: Problem[] = [];
    const now = new Date();
    for (const [i, item] of (items as unknown[]).entries()) {
      const r = parseSendRequest(item, now, this.config.brand);
      if (r.request) requests.push(r.request);
      problems.push(...r.problems.map((p) => (batch ? { index: i, ...p } : p)));
    }
    if (problems.length > 0) throw validationFailed(problems.slice(0, 100) as { field: string; message: string }[]);

    const requestHash = createHash('sha256').update(`${batch ? 'sendBatch' : 'sendEmail'}\n${canonicalJson(body)}`).digest('hex');
    if (idempotencyKey !== undefined) {
      // Fast path: a stored response is replayed without doing any work. The transaction below decides races.
      const stored = await this.db.tenant(auth.organizationId, (c) => this.storedResponse(c, idempotencyKey, requestHash));
      if (stored) return stored;
    }

    const prepared = await this.prepare(auth, requests, batch);
    const refs = await this.writeContent(auth.organizationId, prepared);
    try {
      const result = await this.db.tenant(auth.organizationId, (c) => this.persist(c, auth, prepared, refs, idempotencyKey, requestHash, batch));
      if (result.replayed) await this.store.delete(refs.all);
      return result;
    } catch (err) {
      await this.store.delete(refs.all).catch(() => {});
      throw err;
    }
  }

  /** The stored response for this key, a 409 for a different body, or undefined. Keys expire after 24 hours. */
  private async storedResponse(c: pg.PoolClient, key: string, requestHash: string): Promise<SendResult | undefined> {
    const row = (
      await c.query<{ request_hash: string; status_code: number | null; response: unknown }>(
        "SELECT request_hash, status_code, response FROM idempotency_keys WHERE idempotency_key = $1 AND created_at > now() - interval '24 hours'",
        [key],
      )
    ).rows[0];
    if (!row) return undefined;
    if (row.request_hash !== requestHash) throw new ApiError(409, 'idempotency_conflict', 'Idempotency-Key was used with a different request body');
    return { status: 200, body: row.response, replayed: true };
  }

  /** Domain, plan, policy and template checks, in one read-only tenant transaction, then screening. */
  private async prepare(auth: AuthContext, requests: SendRequest[], batch: boolean): Promise<Prepared[]> {
    const ix = (i: number) => (batch ? i : undefined);
    const prepared = await this.db.tenant(auth.organizationId, async (c) => {
      const names = [...new Set(requests.map((r) => domainOf(r.from.address)))];
      const domains = new Map(
        (
          await c.query<{ id: string; domain_name: string; verification_status: string }>(
            'SELECT id, domain_name, verification_status FROM domains WHERE domain_name = ANY($1) AND deleted_at IS NULL',
            [names],
          )
        ).rows.map((d) => [d.domain_name, d]),
      );
      const plan = (await c.query<{ id: string; name: string; features: Record<string, unknown> }>('SELECT p.id, p.name, p.features FROM organizations o JOIN plans p ON p.id = o.plan_id')).rows[0];

      const out: Prepared[] = [];
      for (const [i, r] of requests.entries()) {
        const name = domainOf(r.from.address);
        const d = domains.get(name);
        if (!d) throw failure(403, 'forbidden', `Add and verify ${name} before sending from it`, ix(i), { field: 'from', reason_code: 'domain_not_found', message: `${name} is not one of this organization's domains` });
        if (d.verification_status !== 'verified') throw failure(403, 'forbidden', `The domain ${name} is not verified yet`, ix(i), { field: 'from', reason_code: 'domain_not_verified', message: `${name} is ${d.verification_status}` });
        if (auth.domainId !== null && d.id !== auth.domainId) throw failure(403, 'forbidden', 'This API key may only send from its own domain', ix(i), { field: 'from', reason_code: 'domain_restricted', message: `this key cannot send from ${name}` });
        if (r.scheduledAt && plan.features.scheduling !== true) {
          throw failure(403, 'forbidden', `Scheduled sending is not included in the ${plan.name} plan`, ix(i), { field: 'scheduled_at', reason_code: 'plan_feature', message: 'scheduling needs a paid plan' });
        }

        let { subject, html, text } = r;
        let templateVersion: number | null = null;
        if (r.templateId) {
          const t = (
            await c.query<{ version: number; subject: string; html: string | null; text: string | null }>(
              `SELECT v.version, v.subject, v.html, v.text FROM templates t
               JOIN template_versions v ON v.template_id = t.id AND v.version = coalesce($2, t.current_version)
               WHERE t.id = $1`,
              [r.templateId, r.templateVersion],
            )
          ).rows[0];
          if (!t) throw failure(422, 'validation_failed', 'The request is invalid', ix(i), { field: r.templateVersion ? 'template_version' : 'template_id', message: r.templateVersion ? 'no such version of the template' : 'no such template' });
          templateVersion = t.version;
          subject = r.subject ?? render(t.subject, r.variables, 'text').replace(/[\r\n]+/g, ' ').trim();
          html = t.html === null ? null : render(t.html, r.variables, 'html');
          text = t.text === null ? null : render(t.text, r.variables, 'text');
          if (!subject) throw failure(422, 'validation_failed', 'The request is invalid', ix(i), { field: 'subject', message: 'the template renders an empty subject; give one' });
          if (!html && !text) throw failure(422, 'validation_failed', 'The request is invalid', ix(i), { field: 'template_id', message: 'the template renders no body' });
        }
        out.push({ id: uuidv7(), request: r, domain: { id: d.id, name: d.domain_name }, subject: subject!, html, text, templateVersion, signals: [] });
      }

      // Active blocks (plan §5.5) on the tenant, this key, a domain or a stream. Other actions are later WPs (4.x).
      const block = (
        await c.query<{ scope: string; reason_code: string }>(
          `SELECT scope, reason_code FROM policy_actions
           WHERE action = 'block' AND overridden_at IS NULL AND (expires_at IS NULL OR expires_at > now())
             AND (scope = 'tenant' OR (scope = 'api_key' AND target_id = $1) OR (scope = 'domain' AND target_id = ANY($2))
                  OR (scope = 'stream' AND parameters->>'stream' = ANY($3)))
           ORDER BY created_at LIMIT 1`,
          [auth.apiKeyId, out.map((p) => p.domain.id), out.map((p) => p.request.stream)],
        )
      ).rows[0];
      if (block) throw new ApiError(403, 'forbidden', `Sending is blocked for this ${block.scope.replace('_', ' ')}`, [{ reason_code: block.reason_code, message: 'an enforcement action is in place; contact support' }]);
      return out;
    });

    for (const [i, p] of prepared.entries()) {
      const s = screenContent({ html: p.html, text: p.text, attachments: p.request.attachments }, this.config.blockedLinkDomains);
      if (s.block) {
        // The refusal is recorded even though nothing is sent.
        await this.db.tenant(auth.organizationId, (c) =>
          securityEvent(c, auth.organizationId, s.block!.reasonCode === 'attachment_blocked' ? 'content.blocked_attachment' : 'content.blocked_link', 'warning', { ...s.block!.details, api_key_id: auth.apiKeyId }),
        );
        throw failure(422, 'validation_failed', 'The request is invalid', ix(i), { field: s.block.field, reason_code: s.block.reasonCode, message: s.block.message });
      }
      p.signals = s.signals;
    }
    return prepared;
  }

  /** Bodies and attachments go to the content store before the transaction (architecture spec §4). */
  private async writeContent(organizationId: string, prepared: Prepared[]) {
    const all: string[] = [];
    const byMessage = new Map<string, { content: string; attachments: { ref: string; sha256: string; size: number }[] }>();
    try {
      for (const p of prepared) {
        const attachments: { ref: string; sha256: string; size: number }[] = [];
        for (const [i, a] of p.request.attachments.entries()) {
          const ref = await this.store.put(contentKey(organizationId, p.id, `attachment-${i}`), a.content);
          all.push(ref);
          attachments.push({ ref, sha256: createHash('sha256').update(a.content).digest('hex'), size: a.content.length });
        }
        const r = p.request;
        const doc = {
          version: 1,
          from: r.from,
          to: r.to,
          cc: r.cc,
          bcc: r.bcc,
          reply_to: r.replyTo,
          subject: p.subject,
          html: p.html,
          text: p.text,
          headers: r.headers,
          attachments: r.attachments.map((a, i) => ({ filename: a.filename, content_type: a.contentType, content_id: a.contentId, ref: attachments[i].ref })),
        };
        const content = await this.store.put(contentKey(organizationId, p.id, 'content.json'), Buffer.from(JSON.stringify(doc)));
        all.push(content);
        byMessage.set(p.id, { content, attachments });
      }
    } catch (err) {
      await this.store.delete(all).catch(() => {});
      throw err;
    }
    return { all, byMessage };
  }

  private async persist(
    c: pg.PoolClient,
    auth: AuthContext,
    prepared: Prepared[],
    refs: Awaited<ReturnType<EmailsService['writeContent']>>,
    idempotencyKey: string | undefined,
    requestHash: string,
    batch: boolean,
  ): Promise<SendResult> {
    const org = auth.organizationId;
    if (idempotencyKey !== undefined) {
      await c.query("DELETE FROM idempotency_keys WHERE idempotency_key = $1 AND created_at <= now() - interval '24 hours'", [idempotencyKey]);
      // A concurrent request with this key waits here until the other transaction ends, then sees its row.
      const inserted = await c.query('INSERT INTO idempotency_keys (organization_id, idempotency_key, request_hash) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [org, idempotencyKey, requestHash]);
      if (inserted.rowCount === 0) {
        const stored = await this.storedResponse(c, idempotencyKey, requestHash);
        if (stored) return stored;
        throw new Error('idempotency key row vanished');
      }
    }

    await this.quota.reserve(c, org, prepared.length);

    const results: Accepted[] = [];
    for (const p of prepared) {
      const r = p.request;
      const status = r.scheduledAt ? 'scheduled' : 'accepted';
      const content = refs.byMessage.get(p.id)!;
      await c.query(
        `INSERT INTO messages (id, organization_id, domain_id, api_key_id, stream, message_status, from_address, reply_to, subject,
           content_ref, headers, tags, template_id, template_version, scheduled_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
        [p.id, org, p.domain.id, auth.apiKeyId, r.stream, status, formatAddress(r.from), r.replyTo.map(formatAddress), p.subject, content.content,
          JSON.stringify(r.headers), JSON.stringify(r.tags), r.templateId, p.templateVersion, r.scheduledAt],
      );
      // One recipient row per address: an address given twice (say in to and bcc) is delivered once, as its first kind.
      const seen = new Set<string>();
      const recipients: { kind: string; a: Address }[] = [];
      for (const [kind, list] of [['to', r.to], ['cc', r.cc], ['bcc', r.bcc]] as const) {
        for (const a of list) if (!seen.has(a.address)) (seen.add(a.address), recipients.push({ kind, a }));
      }
      await c.query(
        `INSERT INTO recipients (id, organization_id, message_id, kind, email)
         SELECT unnest($1::uuid[]), $2, $3, unnest($4::text[]), unnest($5::text[])`,
        [recipients.map(() => uuidv7()), org, p.id, recipients.map((x) => x.kind), recipients.map((x) => x.a.address)],
      );
      for (const [i, a] of r.attachments.entries()) {
        const stored = content.attachments[i];
        await c.query(
          'INSERT INTO attachments (organization_id, message_id, filename, content_type, size_bytes, sha256, storage_ref) VALUES ($1, $2, $3, $4, $5, $6, $7)',
          [org, p.id, a.filename, a.contentType, stored.size, stored.sha256, stored.ref],
        );
      }
      await c.query("INSERT INTO email_events (id, organization_id, message_id, type, data) VALUES ($1, $2, $3, 'accepted', '{}')", [uuidv7(), org, p.id]);
      if (r.scheduledAt) {
        await c.query("INSERT INTO email_events (id, organization_id, message_id, type, data) VALUES ($1, $2, $3, 'scheduled', $4)", [uuidv7(), org, p.id, JSON.stringify({ scheduled_at: r.scheduledAt.toISOString() })]);
        await c.query('INSERT INTO scheduled_messages (message_id, organization_id, send_at) VALUES ($1, $2, $3)', [p.id, org, r.scheduledAt]);
      } else {
        // The outbox relay (DD-06) publishes this to the send queue of the stream after commit.
        await c.query('INSERT INTO outbox (organization_id, topic, payload) VALUES ($1, $2, $3)', [org, `send.${r.stream}`, JSON.stringify({ message_id: p.id })]);
      }
      for (const s of p.signals) await securityEvent(c, org, s.type, 'info', { ...s.details, message_id: p.id });
      results.push(accepted(p.id, status, r.scheduledAt));
    }

    const body = batch ? { object: 'list', data: results } : results[0];
    if (idempotencyKey !== undefined) {
      await c.query('UPDATE idempotency_keys SET status_code = 202, response = $2 WHERE idempotency_key = $1', [idempotencyKey, JSON.stringify(body)]);
    }
    return { status: 202, body, replayed: false };
  }

  // ---- Reading ---------------------------------------------------------------------------------------------

  private static readonly SELECT_EMAIL = `
    SELECT m.id, m.from_address, m.reply_to, m.subject, m.message_status, m.stream, m.tags, m.domain_id, d.domain_name,
           m.template_id, m.scheduled_at, m.accepted_at, m.sent_at, m.content_ref, m.content_purged_at,
           coalesce(array_agg(r.email ORDER BY r.id) FILTER (WHERE r.kind = 'to'), '{}') AS to_list,
           coalesce(array_agg(r.email ORDER BY r.id) FILTER (WHERE r.kind = 'cc'), '{}') AS cc_list,
           coalesce(array_agg(r.email ORDER BY r.id) FILTER (WHERE r.kind = 'bcc'), '{}') AS bcc_list
    FROM messages m JOIN domains d ON d.id = m.domain_id LEFT JOIN recipients r ON r.message_id = m.id`;

  private present(m: EmailRow) {
    return {
      object: 'email' as const,
      id: m.id,
      from: m.from_address,
      to: m.to_list,
      cc: m.cc_list,
      bcc: m.bcc_list,
      reply_to: m.reply_to,
      subject: m.subject,
      status: m.message_status,
      stream: m.stream,
      tags: m.tags,
      domain_id: m.domain_id,
      template_id: m.template_id,
      message_id: `<${m.id}@${m.domain_name}>`,
      scheduled_at: m.scheduled_at?.toISOString() ?? null,
      accepted_at: m.accepted_at.toISOString(),
      sent_at: m.sent_at?.toISOString() ?? null,
    };
  }

  /**
   * The message log's search (WP 1.8, contract v1.2): newest first, by status, stream, recipient, sender, tag, subject
   * text and acceptance time; every filter combines with every other and with paging.
   */
  list(auth: AuthContext, query: Record<string, unknown>) {
    const page = pageQuery(objectBody(query, ['limit', 'after', 'before', 'status', 'stream', 'recipient', 'from', 'tag', 'subject', 'accepted_after', 'accepted_before']));
    const problems: Problem[] = [];
    if (query.status !== undefined && !MESSAGE_STATUSES.includes(query.status as string)) problems.push({ field: 'status', message: 'is not a message status' });
    if (query.stream !== undefined && query.stream !== 'transactional' && query.stream !== 'marketing') problems.push({ field: 'stream', message: 'must be transactional or marketing' });
    const recipient = addressFilter(query, 'recipient', problems);
    const from = addressFilter(query, 'from', problems);
    const tag = query.tag === undefined ? undefined : typeof query.tag === 'string' ? TAG_FILTER.exec(query.tag) : null;
    if (tag === null) problems.push({ field: 'tag', message: 'must be name:value (letters, digits, _ and -)' });
    const subject = query.subject;
    if (subject !== undefined && (typeof subject !== 'string' || subject.length < 1 || subject.length > 200)) problems.push({ field: 'subject', message: 'must be 1 to 200 characters' });
    const acceptedAfter = dateFilter(query, 'accepted_after', problems);
    const acceptedBefore = dateFilter(query, 'accepted_before', problems);
    if (problems.length > 0) throw validationFailed(problems);
    return this.db.tenant(auth.organizationId, async (c) => {
      const where: string[] = [];
      const params: unknown[] = [];
      const add = (sql: (n: string) => string, value: unknown) => (params.push(value), where.push(sql(`$${params.length}`)));
      const cursorId = page.after ?? page.before;
      if (cursorId) {
        if (!(await c.query('SELECT 1 FROM messages WHERE id = $1', [cursorId])).rowCount) throw validationFailed([{ field: page.after ? 'after' : 'before', message: 'no such email' }]);
        add((n) => `(m.accepted_at, m.id) ${page.after ? '<' : '>'} (SELECT accepted_at, id FROM messages WHERE id = ${n})`, cursorId);
      }
      if (query.status !== undefined) add((n) => `m.message_status = ${n}`, query.status);
      if (query.stream !== undefined) add((n) => `m.stream = ${n}`, query.stream);
      if (recipient !== undefined) add((n) => `EXISTS (SELECT 1 FROM recipients x WHERE x.message_id = m.id AND lower(x.email) = lower(${n}))`, recipient);
      // from_address is stored formatted (`Name <address>`): compare its address part.
      if (from !== undefined) add((n) => `lower(coalesce(substring(m.from_address from '<([^<>]*)>\\s*$'), m.from_address)) = lower(${n})`, from);
      if (tag) add((n) => `m.tags @> ${n}::jsonb`, JSON.stringify([{ name: tag[1], value: tag[2] }]));
      if (typeof subject === 'string') add((n) => `m.subject ILIKE ${n}`, containsPattern(subject));
      if (acceptedAfter) add((n) => `m.accepted_at >= ${n}`, acceptedAfter);
      if (acceptedBefore) add((n) => `m.accepted_at < ${n}`, acceptedBefore);
      params.push(page.limit + 1);
      const order = page.before ? 'ASC' : 'DESC';
      const rows = (
        await c.query<EmailRow>(
          `${EmailsService.SELECT_EMAIL} ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
           GROUP BY m.id, d.domain_name ORDER BY m.accepted_at ${order}, m.id ${order} LIMIT $${params.length}`,
          params,
        )
      ).rows;
      const data = rows.slice(0, page.limit);
      if (page.before) data.reverse();
      return { object: 'list' as const, has_more: rows.length > page.limit, data: data.map((m) => this.present(m)) };
    });
  }

  async get(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Email');
    const { m, recipients, attempts } = await this.db.tenant(auth.organizationId, async (c) => {
      const m = (await c.query<EmailRow>(`${EmailsService.SELECT_EMAIL} WHERE m.id = $1 GROUP BY m.id, d.domain_name`, [id])).rows[0];
      if (!m) throw notFound('Email');
      const recipients = (
        await c.query<{ email: string; kind: string; status: string; last_event_at: Date | null }>('SELECT email, kind, status, last_event_at FROM recipients WHERE message_id = $1 ORDER BY id', [id])
      ).rows;
      // Every attempt, failovers included: provider is the transport's configured name. The router's pool and chain stay internal.
      const attempts = (
        await c.query<AttemptRow>(
          `SELECT attempt_number, routing_decision->>'transport' AS provider, outcome, smtp_stage, response_code, response_text, started_at, finished_at, recipients
           FROM delivery_attempts WHERE message_id = $1 ORDER BY attempt_number, started_at, coalesce((routing_decision->>'position')::int, 0)`,
          [id],
        )
      ).rows;
      return { m, recipients, attempts };
    });
    let html: string | null = null;
    let text: string | null = null;
    if (m.content_ref && !m.content_purged_at) {
      const raw = await this.store.get(m.content_ref);
      if (raw) ({ html, text } = JSON.parse(raw.toString('utf8')) as { html: string | null; text: string | null });
    }
    return {
      ...this.present(m),
      html,
      text,
      content_purged_at: m.content_purged_at?.toISOString() ?? null,
      recipients: recipients.map((r) => ({ email: r.email, kind: r.kind, status: r.status, last_event_at: r.last_event_at?.toISOString() ?? null })),
      attempts: attempts.map((a) => ({
        attempt: a.attempt_number,
        provider: a.provider ?? 'unknown',
        outcome: a.outcome,
        smtp_stage: a.smtp_stage,
        response_code: a.response_code,
        response: a.response_text,
        started_at: a.started_at.toISOString(),
        finished_at: a.finished_at?.toISOString() ?? null,
        recipients: a.recipients.map((x) => ({ email: x.email, outcome: x.outcome, response: x.response ?? null })),
      })),
    };
  }

  events(auth: AuthContext, id: string, query: Record<string, unknown>) {
    if (!UUID.test(id)) throw notFound('Email');
    const page = pageQuery(objectBody(query, ['limit', 'after']));
    return this.db.tenant(auth.organizationId, async (c) => {
      if (!(await c.query('SELECT 1 FROM messages WHERE id = $1', [id])).rowCount) throw notFound('Email');
      const params: unknown[] = [id];
      let cursor = '';
      if (page.after) {
        if (!(await c.query('SELECT 1 FROM email_events WHERE id = $1 AND message_id = $2', [page.after, id])).rowCount) throw validationFailed([{ field: 'after', message: 'no such event of this email' }]);
        params.push(page.after);
        cursor = 'AND (e.occurred_at, e.id) > (SELECT occurred_at, id FROM email_events WHERE id = $2)';
      }
      params.push(page.limit + 1);
      const rows = (
        await c.query<{ id: string; type: string; email: string | null; occurred_at: Date; data: Record<string, unknown> }>(
          `SELECT e.id, e.type, r.email, e.occurred_at, e.data FROM email_events e LEFT JOIN recipients r ON r.id = e.recipient_id
           WHERE e.message_id = $1 AND e.type <> 'unsubscribed' ${cursor}
           ORDER BY e.occurred_at, e.id LIMIT $${params.length}`,
          params,
        )
      ).rows;
      return {
        object: 'list' as const,
        has_more: rows.length > page.limit,
        data: rows.slice(0, page.limit).map((e) => ({
          object: 'event' as const,
          id: e.id,
          // The database records a deferral; the contract calls it delivery_delayed (as webhooks do).
          type: contractEventType(e.type),
          recipient: e.email,
          created_at: e.occurred_at.toISOString(),
          data: e.data,
        })),
      };
    });
  }

  /**
   * The activity feed (GET /v1/activity, contract v1.2): every email's events, newest first, by type, email and
   * recipient. Unsubscribes are contact events, not email events, and stay out (as in events()).
   */
  activity(auth: AuthContext, query: Record<string, unknown>) {
    const page = pageQuery(objectBody(query, ['limit', 'after', 'before', 'type', 'email_id', 'recipient']));
    const problems: Problem[] = [];
    const type = query.type === undefined ? undefined : EVENT_TYPES[query.type as string];
    if (query.type !== undefined && type === undefined) problems.push({ field: 'type', message: 'is not an email event type' });
    if (query.email_id !== undefined && (typeof query.email_id !== 'string' || !UUID.test(query.email_id))) problems.push({ field: 'email_id', message: 'must be an id' });
    const recipient = addressFilter(query, 'recipient', problems);
    if (problems.length > 0) throw validationFailed(problems);
    return this.db.tenant(auth.organizationId, async (c) => {
      const where = [`e.type <> 'unsubscribed'`];
      const params: unknown[] = [];
      const add = (sql: (n: string) => string, value: unknown) => (params.push(value), where.push(sql(`$${params.length}`)));
      const cursorId = page.after ?? page.before;
      if (cursorId) {
        if (!(await c.query(`SELECT 1 FROM email_events WHERE id = $1 AND type <> 'unsubscribed'`, [cursorId])).rowCount) {
          throw validationFailed([{ field: page.after ? 'after' : 'before', message: 'no such event' }]);
        }
        add((n) => `(e.occurred_at, e.id) ${page.after ? '<' : '>'} (SELECT occurred_at, id FROM email_events WHERE id = ${n})`, cursorId);
      }
      if (type !== undefined) add((n) => `e.type = ${n}`, type);
      if (query.email_id !== undefined) add((n) => `e.message_id = ${n}`, query.email_id);
      if (recipient !== undefined) add((n) => `lower(r.email) = lower(${n})`, recipient);
      params.push(page.limit + 1);
      const order = page.before ? 'ASC' : 'DESC';
      const rows = (
        await c.query<{ id: string; message_id: string; type: string; email: string | null; occurred_at: Date; data: Record<string, unknown> }>(
          `SELECT e.id, e.message_id, e.type, r.email, e.occurred_at, e.data FROM email_events e LEFT JOIN recipients r ON r.id = e.recipient_id
           WHERE ${where.join(' AND ')} ORDER BY e.occurred_at ${order}, e.id ${order} LIMIT $${params.length}`,
          params,
        )
      ).rows;
      const data = rows.slice(0, page.limit);
      if (page.before) data.reverse();
      return {
        object: 'list' as const,
        has_more: rows.length > page.limit,
        data: data.map((e) => ({
          object: 'event' as const,
          id: e.id,
          type: contractEventType(e.type),
          recipient: e.email,
          created_at: e.occurred_at.toISOString(),
          data: e.data,
          email_id: e.message_id,
        })),
      };
    });
  }

  // ---- Changing a waiting email --------------------------------------------------------------------------

  reschedule(auth: AuthContext, id: string, body: unknown) {
    if (!UUID.test(id)) throw notFound('Email');
    const b = objectBody(body, ['scheduled_at']);
    const at = typeof b.scheduled_at === 'string' && ISO_DATE_TIME.test(b.scheduled_at) ? new Date(b.scheduled_at) : null;
    if (!at || Number.isNaN(at.getTime())) throw validationFailed([{ field: 'scheduled_at', message: 'must be an ISO 8601 date-time with a time zone' }]);
    if (at.getTime() <= Date.now()) throw validationFailed([{ field: 'scheduled_at', message: 'must be in the future (cancel and send again to send now)' }]);
    if (at.getTime() - Date.now() > MAX_SCHEDULE_DAYS * 86_400_000) throw validationFailed([{ field: 'scheduled_at', message: `must be at most ${MAX_SCHEDULE_DAYS} days ahead` }]);
    return this.db.tenant(auth.organizationId, async (c) => {
      const r = await c.query("UPDATE messages SET scheduled_at = $2, updated_at = now() WHERE id = $1 AND message_status = 'scheduled' RETURNING id", [id, at]);
      if (r.rowCount === 0) await this.wrongState(c, id, 'Only a scheduled email can be rescheduled');
      await c.query('UPDATE scheduled_messages SET send_at = $2, enqueued_at = NULL WHERE message_id = $1', [id, at]);
      await c.query("INSERT INTO email_events (id, organization_id, message_id, type, data) VALUES ($1, $2, $3, 'scheduled', $4)", [uuidv7(), auth.organizationId, id, JSON.stringify({ scheduled_at: at.toISOString(), rescheduled: true })]);
      return accepted(id, 'scheduled', at);
    });
  }

  cancel(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Email');
    return this.db.tenant(auth.organizationId, async (c) => {
      // A worker claims an email by moving it to `sending`; until then it can be canceled (contract).
      const r = await c.query<{ today: boolean }>(
        `UPDATE messages SET message_status = 'canceled', updated_at = now()
         WHERE id = $1 AND message_status IN ('accepted', 'queued', 'scheduled')
         RETURNING date_trunc('day', accepted_at, 'UTC') = date_trunc('day', now(), 'UTC') AS today`,
        [id],
      );
      if (r.rowCount === 0) await this.wrongState(c, id, 'This email can no longer be canceled');
      await c.query('DELETE FROM scheduled_messages WHERE message_id = $1', [id]);
      await c.query("INSERT INTO email_events (id, organization_id, message_id, type) VALUES ($1, $2, $3, 'canceled')", [uuidv7(), auth.organizationId, id]);
      // Quota is counted per UTC day: an email canceled on the day it was accepted gives its quota back.
      if (r.rows[0].today) await this.quota.release(c, auth.organizationId, 1);
      return accepted(id, 'canceled', null);
    });
  }

  /** 404 for an unknown (or another organization's) email, else 409 with its state. */
  private async wrongState(c: pg.PoolClient, id: string, message: string): Promise<never> {
    const m = (await c.query<{ message_status: string }>('SELECT message_status FROM messages WHERE id = $1', [id])).rows[0];
    if (!m) throw notFound('Email');
    throw new ApiError(409, 'invalid_state', `${message}: it is ${m.message_status}`);
  }
}

interface EmailRow {
  id: string;
  from_address: string;
  reply_to: string[];
  subject: string;
  message_status: string;
  stream: string;
  tags: { name: string; value: string }[];
  domain_id: string;
  domain_name: string;
  template_id: string | null;
  scheduled_at: Date | null;
  accepted_at: Date;
  sent_at: Date | null;
  content_ref: string | null;
  content_purged_at: Date | null;
  to_list: string[];
  cc_list: string[];
  bcc_list: string[];
}

interface AttemptRow {
  attempt_number: number;
  provider: string | null;
  outcome: string;
  smtp_stage: string | null;
  response_code: string | null;
  response_text: string | null;
  started_at: Date;
  finished_at: Date | null;
  recipients: { email: string; outcome: string; response?: string | null }[];
}
