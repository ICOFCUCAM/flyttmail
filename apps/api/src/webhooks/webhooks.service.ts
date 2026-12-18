import { randomBytes, randomUUID } from 'node:crypto';
import { isIP } from 'node:net';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type pg from 'pg';
import { isPrivateAddress, newSigningSecret } from '@flyttmail/webhook-worker';
import type { AuthContext } from '../auth/auth.ts';
import { ApiError, notFound, validationFailed, type FieldProblem } from '../common/errors.ts';
import { securityEvent } from '../common/security-events.ts';
import { objectBody, pageQuery, UUID, type Page } from '../common/validate.ts';
import type { ApiConfig } from '../config.ts';
import { CONFIG, Database } from '../database.ts';

// Webhook endpoints and their delivery log (WP 2.3; contract operations createWebhook … listWebhookDeliveries, and
// replayWebhookDelivery of contract v1.1).
// Signing secrets go to the secret store (S-09); the database keeps only their references, and the API never reads a
// secret back: it is shown once, on creation and on rotation. Deliveries are made by services/webhook-worker.

/** The contract's EventType values an endpoint may subscribe to. */
export const WEBHOOK_EVENT_TYPES = [
  '*', 'email.scheduled', 'email.sent', 'email.delivered', 'email.delivery_delayed', 'email.delivery_uncertain', 'email.bounced',
  'email.complained', 'email.failed', 'email.suppressed', 'email.canceled', 'email.opened', 'email.clicked', 'contact.unsubscribed',
  'domain.verified', 'domain.failed', 'domain.dns_changed',
];
/** How long the previous secret still signs after a rotation (contract: 24 hours, proposed until WP 2.4 confirms it). */
export const ROTATION_OVERLAP_HOURS = 24;
/** Endpoints per organization. */
export const MAX_ENDPOINTS = 20;

interface EndpointRow {
  id: string;
  url: string;
  event_types: string[];
  enabled: boolean;
  created_at: Date;
}

const present = (e: EndpointRow) => ({ object: 'webhook' as const, id: e.id, url: e.url, events: e.event_types, enabled: e.enabled, created_at: e.created_at });

interface DeliveryRow {
  id: string;
  event_id: string;
  event_type: string;
  status: string;
  attempts: number;
  last_status_code: number | null;
  last_error: string | null;
  next_attempt_at: Date | null;
  created_at: Date;
}

export const presentDelivery = (d: DeliveryRow) => ({
  object: 'webhook_delivery' as const,
  id: d.id,
  event_id: d.event_id,
  event_type: d.event_type,
  status: d.status,
  attempts: d.attempts,
  last_status_code: d.last_status_code,
  last_error: d.last_error,
  next_attempt_at: d.next_attempt_at,
  created_at: d.created_at,
});

/**
 * An https URL a receiver can be reached at: no credentials, no fragment, no address or name inside private networks
 * (checked again, after DNS, by the worker before every request).
 */
function checkUrl(value: unknown, problems: FieldProblem[]): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) {
    problems.push({ field: 'url', message: 'must be an https URL of at most 2048 characters' });
    return undefined;
  }
  let u: URL;
  try {
    u = new URL(value);
  } catch {
    problems.push({ field: 'url', message: 'must be an absolute https URL' });
    return undefined;
  }
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (u.protocol !== 'https:') problems.push({ field: 'url', message: 'must use https' });
  else if (u.username || u.password) problems.push({ field: 'url', message: 'must not contain credentials' });
  else if (u.hash) problems.push({ field: 'url', message: 'must not contain a fragment' });
  else if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local') || (isIP(host) && isPrivateAddress(host)) || (!isIP(host) && !host.includes('.')))
    problems.push({ field: 'url', message: 'must be reachable from the internet (no private, local or reserved hosts)' });
  else return u.toString();
  return undefined;
}

function checkEvents(value: unknown, problems: FieldProblem[]): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0 || value.some((e) => typeof e !== 'string')) {
    problems.push({ field: 'events', message: 'must be a non-empty list of event types' });
    return undefined;
  }
  const unknown = value.filter((e) => !WEBHOOK_EVENT_TYPES.includes(e));
  if (unknown.length > 0) problems.push({ field: 'events', message: `unknown event types: ${unknown.join(', ')}` });
  else if (new Set(value).size !== value.length) problems.push({ field: 'events', message: 'must not repeat an event type' });
  else return value as string[];
  return undefined;
}

@Injectable()
export class WebhooksService {
  private readonly log = new Logger('Webhooks');
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: ApiConfig,
  ) {}

  private get store() {
    if (!this.config.secrets) throw new ApiError(503, 'service_unavailable', 'Webhook signing secrets need the secret store, which is not configured');
    return this.config.secrets;
  }

  /** A new reference for one secret of one endpoint; a rotation gets a new one, so both can be kept. */
  private ref(organizationId: string, endpointId: string) {
    return `${this.config.webhookSecretPrefix}/${organizationId}/${endpointId}/${randomBytes(6).toString('hex')}`;
  }

  /** Removing a secret that is no longer referenced: failure leaves an orphan in the store, never a broken endpoint. */
  private async forget(refs: (string | null)[]) {
    for (const r of refs) if (r) await this.config.secrets?.delete(r).catch((err: Error) => this.log.warn(`could not delete a webhook secret: ${err.message}`));
  }

  private async plan(c: pg.PoolClient) {
    const p = (await c.query<{ name: string; features: Record<string, unknown> }>('SELECT p.name, p.features FROM organizations o JOIN plans p ON p.id = o.plan_id')).rows[0]!;
    if (p.features.webhooks !== true) throw new ApiError(403, 'forbidden', `Webhooks are not included in the ${p.name} plan`, [{ reason_code: 'plan_feature', message: 'webhooks need a paid plan' }]);
  }

  async create(auth: AuthContext, body: unknown) {
    const b = objectBody(body, ['url', 'events']);
    const problems: FieldProblem[] = [];
    if (b.url === undefined) problems.push({ field: 'url', message: 'is required' });
    if (b.events === undefined) problems.push({ field: 'events', message: 'is required' });
    const url = b.url === undefined ? undefined : checkUrl(b.url, problems);
    const events = b.events === undefined ? undefined : checkEvents(b.events, problems);
    if (problems.length > 0) throw validationFailed(problems);
    const store = this.store;
    const org = auth.organizationId;
    // Checked before the secret is written, so a refused request leaves nothing behind.
    await this.db.tenant(org, async (c) => {
      await this.plan(c);
      const n = (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM webhook_endpoints')).rows[0]!.n;
      if (n >= MAX_ENDPOINTS) throw new ApiError(403, 'forbidden', `An organization can have at most ${MAX_ENDPOINTS} webhook endpoints`, [{ reason_code: 'endpoint_limit', message: 'delete an endpoint first' }]);
    });
    const id = randomUUID();
    const secret = newSigningSecret();
    const ref = this.ref(org, id);
    await store.put(ref, { signing_secret: secret });
    try {
      return await this.db.tenant(org, async (c) => {
        const row = (
          await c.query<EndpointRow>(
            'INSERT INTO webhook_endpoints (id, organization_id, url, event_types, signing_secret_ref) VALUES ($1, $2, $3, $4, $5) RETURNING id, url, event_types, enabled, created_at',
            [id, org, url, events, ref],
          )
        ).rows[0]!;
        await securityEvent(c, org, 'webhook.created', 'info', { webhook_id: id, url, events });
        return { ...present(row), signing_secret: secret };
      });
    } catch (err) {
      await this.forget([ref]);
      throw err;
    }
  }

  list(auth: AuthContext, query: Record<string, unknown>) {
    const page = pageQuery(query);
    return this.db.tenant(auth.organizationId, (c) => this.page(c, page, 'webhook_endpoints', 'id, url, event_types, enabled, created_at', '', [], 'webhook endpoint', present));
  }

  get(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Webhook');
    return this.db.tenant(auth.organizationId, async (c) => {
      const row = (await c.query<EndpointRow>('SELECT id, url, event_types, enabled, created_at FROM webhook_endpoints WHERE id = $1', [id])).rows[0];
      if (!row) throw notFound('Webhook');
      return present(row);
    });
  }

  update(auth: AuthContext, id: string, body: unknown) {
    if (!UUID.test(id)) throw notFound('Webhook');
    const b = objectBody(body, ['url', 'events', 'enabled']);
    const problems: FieldProblem[] = [];
    if (Object.keys(b).length === 0) problems.push({ field: '(body)', message: 'must change at least one of url, events, enabled' });
    const url = b.url === undefined ? undefined : checkUrl(b.url, problems);
    const events = b.events === undefined ? undefined : checkEvents(b.events, problems);
    if (b.enabled !== undefined && typeof b.enabled !== 'boolean') problems.push({ field: 'enabled', message: 'must be true or false' });
    if (problems.length > 0) throw validationFailed(problems);
    return this.db.tenant(auth.organizationId, async (c) => {
      const row = (
        await c.query<EndpointRow>(
          `UPDATE webhook_endpoints SET url = coalesce($2, url), event_types = coalesce($3, event_types), enabled = coalesce($4, enabled)
           WHERE id = $1 RETURNING id, url, event_types, enabled, created_at`,
          [id, url ?? null, events ?? null, (b.enabled as boolean | undefined) ?? null],
        )
      ).rows[0];
      if (!row) throw notFound('Webhook');
      await securityEvent(c, auth.organizationId, 'webhook.updated', 'info', { webhook_id: id, changed: Object.keys(b) });
      return present(row);
    });
  }

  /** Deletes the endpoint and its pending deliveries (contract), then its secrets. */
  async remove(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Webhook');
    const refs = await this.db.tenant(auth.organizationId, async (c) => {
      const r = (await c.query<{ signing_secret_ref: string; previous_secret_ref: string | null }>('DELETE FROM webhook_endpoints WHERE id = $1 RETURNING signing_secret_ref, previous_secret_ref', [id])).rows[0];
      if (!r) throw notFound('Webhook');
      await securityEvent(c, auth.organizationId, 'webhook.deleted', 'info', { webhook_id: id });
      return [r.signing_secret_ref, r.previous_secret_ref];
    });
    await this.forget(refs);
    return { object: 'webhook' as const, id, deleted: true as const };
  }

  /** A new secret; the current one keeps signing beside it for the overlap, so receivers can switch without a gap. */
  async rotate(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Webhook');
    const store = this.store;
    const org = auth.organizationId;
    const exists = await this.db.tenant(org, async (c) => (await c.query('SELECT 1 FROM webhook_endpoints WHERE id = $1', [id])).rowCount);
    if (!exists) throw notFound('Webhook');
    const secret = newSigningSecret();
    const ref = this.ref(org, id);
    await store.put(ref, { signing_secret: secret });
    let dropped: string | null = null;
    try {
      const r = await this.db.tenant(org, async (c) => {
        const old = (await c.query<{ previous_secret_ref: string | null }>('SELECT previous_secret_ref FROM webhook_endpoints WHERE id = $1 FOR UPDATE', [id])).rows[0];
        if (!old) throw notFound('Webhook');
        // A second rotation inside the overlap: the oldest secret stops signing now.
        dropped = old.previous_secret_ref;
        const row = (
          await c.query<{ previous_secret_expires_at: Date }>(
            `UPDATE webhook_endpoints SET previous_secret_ref = signing_secret_ref, signing_secret_ref = $2,
               previous_secret_expires_at = now() + make_interval(hours => $3)
             WHERE id = $1 RETURNING previous_secret_expires_at`,
            [id, ref, ROTATION_OVERLAP_HOURS],
          )
        ).rows[0]!;
        await securityEvent(c, org, 'webhook.secret_rotated', 'info', { webhook_id: id, previous_secret_expires_at: row.previous_secret_expires_at });
        return row;
      });
      await this.forget([dropped]);
      return { object: 'webhook' as const, id, signing_secret: secret, previous_secret_expires_at: r.previous_secret_expires_at };
    } catch (err) {
      await this.forget([ref]);
      throw err;
    }
  }

  /** Deliveries to one endpoint, newest first. */
  deliveries(auth: AuthContext, id: string, query: Record<string, unknown>) {
    if (!UUID.test(id)) throw notFound('Webhook');
    const page = pageQuery(query);
    return this.db.tenant(auth.organizationId, async (c) => {
      if (!(await c.query('SELECT 1 FROM webhook_endpoints WHERE id = $1', [id])).rowCount) throw notFound('Webhook');
      return this.page(
        c,
        page,
        'webhook_deliveries',
        'id, event_id, event_type, status, attempts, last_status_code, last_error, next_attempt_at, created_at',
        'endpoint_id = $1',
        [id],
        'delivery of this endpoint',
        presentDelivery,
      );
    });
  }

  /**
   * Contract v1.1 replayWebhookDelivery: a succeeded or failed delivery goes again, with the body and webhook-id of
   * its first attempt (the worker signs it afresh). One still pending or retrying is already on its way: 409.
   */
  replay(auth: AuthContext, id: string, deliveryId: string) {
    if (!UUID.test(id) || !UUID.test(deliveryId)) throw notFound('Webhook delivery');
    return this.db.tenant(auth.organizationId, async (c) => {
      const d = (
        await c.query<DeliveryRow & { previous: string }>(
          `WITH old AS (SELECT id, status FROM webhook_deliveries WHERE id = $2 AND endpoint_id = $1 FOR UPDATE)
           UPDATE webhook_deliveries d SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, last_status_code = NULL, delivered_at = NULL
           FROM old WHERE d.id = old.id AND old.status IN ('succeeded', 'failed')
           RETURNING d.id, d.event_id, d.event_type, d.status, d.attempts, d.last_status_code, d.last_error, d.next_attempt_at, d.created_at, old.status AS previous`,
          [id, deliveryId],
        )
      ).rows[0];
      if (!d) {
        const state = (await c.query<{ status: string }>('SELECT status FROM webhook_deliveries WHERE id = $2 AND endpoint_id = $1', [id, deliveryId])).rows[0];
        if (!state) throw notFound('Webhook delivery');
        throw new ApiError(409, 'invalid_state', `The delivery is ${state.status}: it will be sent without a replay`, [{ reason_code: 'delivery_in_progress', message: 'only succeeded and failed deliveries can be replayed' }]);
      }
      await securityEvent(c, auth.organizationId, 'webhook.replayed', 'info', { webhook_id: id, delivery_ids: [deliveryId], previous_status: d.previous, by: 'customer' });
      return presentDelivery(d);
    });
  }

  /** Newest first, paged by id (contract: limit, after, before), within the tenant's rows. */
  private async page<R, O>(c: pg.PoolClient, page: Page, table: string, columns: string, filter: string, params: unknown[], what: string, map: (r: R) => O) {
    const where = filter ? [filter] : [];
    const p = [...params];
    const cursorId = page.after ?? page.before;
    if (cursorId) {
      p.push(cursorId);
      const at = `$${p.length}`;
      if (!(await c.query(`SELECT 1 FROM ${table} WHERE id = ${at}${filter ? ` AND ${filter}` : ''}`, p)).rowCount) throw validationFailed([{ field: page.after ? 'after' : 'before', message: `no such ${what}` }]);
      where.push(`(created_at, id) ${page.after ? '<' : '>'} (SELECT created_at, id FROM ${table} WHERE id = ${at})`);
    }
    p.push(page.limit + 1);
    const order = page.before ? 'ASC' : 'DESC';
    const rows = (await c.query(`SELECT ${columns} FROM ${table} ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at ${order}, id ${order} LIMIT $${p.length}`, p)).rows as R[];
    const hasMore = rows.length > page.limit;
    const data = rows.slice(0, page.limit);
    if (page.before) data.reverse();
    return { object: 'list' as const, has_more: hasMore, data: data.map(map) };
  }
}
