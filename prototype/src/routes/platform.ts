// Domains, API keys, webhooks, suppressions, account/usage, analytics and activity logs.
import type { FastifyInstance } from 'fastify';
import { randomBytes } from 'node:crypto';
import type { AppContext } from '../server.ts';
import { authenticate, createApiKey, requireFeature, type Permission } from '../auth.ts';
import { securityEvent } from '../services/security.ts';
import { PLANS } from '../config.ts';
import { ApiError, now, parseAddress, parseJson, newId } from '../lib/util.ts';
import { createDomain, getDomain, publicDomain, verifyDomain, type DomainRow } from '../services/domains.ts';
import { EVENT_TYPES } from '../services/events.ts';
import { suppress } from '../services/suppressions.ts';
import { usageFor } from '../services/emails.ts';

type IdParams = { id: string };

export function platformRoutes(app: FastifyInstance, { db, config, resolver }: AppContext) {
  // ---- Account & usage --------------------------------------------------------------------
  app.get('/v1/account', async (req) => {
    const auth = authenticate(db, req);
    const acc = db.prepare('SELECT id, name, plan, status, suspended_reason, created_at FROM accounts WHERE id = ?').get(auth.accountId) as Record<string, unknown>;
    return { ...acc, limits: PLANS[auth.plan], usage: usageFor(db, auth.accountId) };
  });

  // ---- Domains ------------------------------------------------------------------------------
  app.post('/v1/domains', async (req, reply) => {
    const auth = authenticate(db, req);
    const { name } = (req.body ?? {}) as { name?: string };
    if (!name) throw new ApiError(422, 'validation_error', '`name` is required');
    const domain = createDomain(db, config, auth.accountId, auth.plan, name);
    securityEvent(db, auth.accountId, 'domain.created', 'info', { domain: domain.name, key_id: auth.keyId, ip: req.ip });
    return reply.code(201).send(publicDomain(domain));
  });

  app.get('/v1/domains', async (req) => {
    const auth = authenticate(db, req);
    const rows = db.prepare('SELECT * FROM domains WHERE account_id = ? ORDER BY created_at').all(auth.accountId) as unknown as DomainRow[];
    return { data: rows.map(publicDomain) };
  });

  app.get('/v1/domains/:id', async (req) => {
    const auth = authenticate(db, req);
    return publicDomain(getDomain(db, auth.accountId, (req.params as IdParams).id));
  });

  app.post('/v1/domains/:id/verify', async (req) => {
    const auth = authenticate(db, req);
    const before = getDomain(db, auth.accountId, (req.params as IdParams).id);
    const after = await verifyDomain(db, resolver, auth.accountId, before.id);
    if (before.status === 'verified' && after.status !== 'verified') {
      // DNS records of a live sending domain were changed or removed.
      securityEvent(db, auth.accountId, 'domain.dns_changed', 'warning', { domain: after.name, records: JSON.parse(after.records_json) });
    }
    return publicDomain(after);
  });

  app.patch('/v1/domains/:id', async (req) => {
    const auth = authenticate(db, req);
    const d = getDomain(db, auth.accountId, (req.params as IdParams).id);
    const body = (req.body ?? {}) as { open_tracking?: boolean; click_tracking?: boolean };
    db.prepare('UPDATE domains SET open_tracking = ?, click_tracking = ? WHERE id = ?').run(
      body.open_tracking === undefined ? d.open_tracking : body.open_tracking ? 1 : 0,
      body.click_tracking === undefined ? d.click_tracking : body.click_tracking ? 1 : 0,
      d.id,
    );
    return publicDomain(getDomain(db, auth.accountId, d.id));
  });

  app.delete('/v1/domains/:id', async (req) => {
    const auth = authenticate(db, req);
    const d = getDomain(db, auth.accountId, (req.params as IdParams).id);
    db.prepare('UPDATE emails SET domain_id = NULL WHERE domain_id = ?').run(d.id);
    db.prepare('DELETE FROM domains WHERE id = ?').run(d.id);
    securityEvent(db, auth.accountId, 'domain.deleted', 'warning', { domain: d.name, key_id: auth.keyId, ip: req.ip });
    return { id: d.id, deleted: true };
  });

  // ---- API keys -----------------------------------------------------------------------------
  app.post('/v1/api-keys', async (req, reply) => {
    const auth = authenticate(db, req);
    const body = (req.body ?? {}) as { name?: string; permission?: Permission; domain_id?: string };
    if (!body.name) throw new ApiError(422, 'validation_error', '`name` is required');
    const permission = body.permission ?? 'full';
    if (!['full', 'sending'].includes(permission)) throw new ApiError(422, 'validation_error', 'permission must be full or sending');
    if (body.domain_id) getDomain(db, auth.accountId, body.domain_id);
    const key = createApiKey(db, auth.accountId, body.name, permission, body.domain_id ?? null);
    securityEvent(db, auth.accountId, 'api_key.created', 'info', { key_id: key.id, permission, by_key: auth.keyId, ip: req.ip });
    return reply.code(201).send(key);
  });

  app.get('/v1/api-keys', async (req) => {
    const auth = authenticate(db, req);
    return {
      data: db
        .prepare('SELECT id, name, prefix, permission, domain_id, created_at, last_used_at FROM api_keys WHERE account_id = ? AND revoked_at IS NULL ORDER BY created_at')
        .all(auth.accountId),
    };
  });

  app.delete('/v1/api-keys/:id', async (req) => {
    const auth = authenticate(db, req);
    const { id } = req.params as IdParams;
    if (id === auth.keyId) throw new ApiError(409, 'conflict', 'You cannot revoke the key making this request');
    const res = db.prepare('UPDATE api_keys SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL').run(now(), id, auth.accountId);
    if (res.changes !== 1) throw new ApiError(404, 'not_found', `API key ${id} not found`);
    securityEvent(db, auth.accountId, 'api_key.revoked', 'info', { key_id: id, by_key: auth.keyId, ip: req.ip });
    return { id, revoked: true };
  });

  // ---- Webhooks -----------------------------------------------------------------------------
  app.post('/v1/webhooks', async (req, reply) => {
    const auth = authenticate(db, req);
    requireFeature(auth, 'webhooks');
    const body = (req.body ?? {}) as { url?: string; events?: string[] };
    let url: URL;
    try {
      url = new URL(body.url ?? '');
    } catch {
      throw new ApiError(422, 'validation_error', '`url` must be an absolute URL');
    }
    if (url.protocol !== 'https:' && process.env.NODE_ENV === 'production') throw new ApiError(422, 'validation_error', 'Webhook URLs must use https');
    const events = body.events?.length ? body.events : ['*'];
    for (const e of events) {
      if (e !== '*' && !(EVENT_TYPES as readonly string[]).includes(e)) throw new ApiError(422, 'validation_error', `Unknown event ${e}`);
    }
    const id = newId('wh');
    const secret = `whsec_${randomBytes(24).toString('base64url')}`;
    db.prepare('INSERT INTO webhooks (id, account_id, url, events_json, secret, created_at) VALUES (?,?,?,?,?,?)').run(
      id,
      auth.accountId,
      url.toString(),
      JSON.stringify(events),
      secret,
      now(),
    );
    return reply.code(201).send({ id, url: url.toString(), events, secret });
  });

  app.get('/v1/webhooks', async (req) => {
    const auth = authenticate(db, req);
    const rows = db.prepare('SELECT id, url, events_json, enabled, created_at FROM webhooks WHERE account_id = ?').all(auth.accountId) as {
      id: string;
      url: string;
      events_json: string;
      enabled: number;
      created_at: string;
    }[];
    return { data: rows.map((w) => ({ id: w.id, url: w.url, events: parseJson(w.events_json, []), enabled: Boolean(w.enabled), created_at: w.created_at })) };
  });

  app.get('/v1/webhooks/:id/deliveries', async (req) => {
    const auth = authenticate(db, req);
    const { id } = req.params as IdParams;
    const hook = db.prepare('SELECT id FROM webhooks WHERE id = ? AND account_id = ?').get(id, auth.accountId);
    if (!hook) throw new ApiError(404, 'not_found', `Webhook ${id} not found`);
    return {
      data: db
        .prepare('SELECT id, event_type, status, attempts, response_status, last_error, created_at, delivered_at FROM webhook_deliveries WHERE webhook_id = ? ORDER BY created_at DESC LIMIT 100')
        .all(id),
    };
  });

  app.delete('/v1/webhooks/:id', async (req) => {
    const auth = authenticate(db, req);
    const { id } = req.params as IdParams;
    const res = db.prepare('DELETE FROM webhooks WHERE id = ? AND account_id = ?').run(id, auth.accountId);
    if (res.changes !== 1) throw new ApiError(404, 'not_found', `Webhook ${id} not found`);
    return { id, deleted: true };
  });

  // ---- Suppressions -------------------------------------------------------------------------
  app.get('/v1/suppressions', async (req) => {
    const auth = authenticate(db, req);
    return { data: db.prepare('SELECT email, reason, detail, created_at FROM suppressions WHERE account_id = ? ORDER BY created_at DESC LIMIT 500').all(auth.accountId) };
  });

  app.post('/v1/suppressions', async (req, reply) => {
    const auth = authenticate(db, req);
    const { email } = (req.body ?? {}) as { email?: string };
    const address = parseAddress(email ?? '').address;
    suppress(db, auth.accountId, address, 'manual');
    return reply.code(201).send({ email: address, reason: 'manual' });
  });

  app.delete('/v1/suppressions/:email', async (req) => {
    const auth = authenticate(db, req);
    const email = decodeURIComponent((req.params as { email: string }).email).toLowerCase();
    const res = db.prepare('DELETE FROM suppressions WHERE account_id = ? AND email = ?').run(auth.accountId, email);
    if (res.changes !== 1) throw new ApiError(404, 'not_found', `${email} is not suppressed`);
    return { email, deleted: true };
  });

  // ---- Delivery intelligence ----------------------------------------------------------------
  app.get('/v1/analytics', async (req) => {
    const auth = authenticate(db, req);
    requireFeature(auth, 'analytics');
    const days = Math.min(Math.max(Number((req.query as { days?: string }).days ?? 30), 1), 365);
    const since = new Date(Date.now() - days * 86400_000).toISOString();
    const rows = db
      .prepare(
        `SELECT substr(created_at, 1, 10) AS day, type, COUNT(*) AS n FROM email_events
         WHERE account_id = ? AND created_at >= ? GROUP BY day, type ORDER BY day`,
      )
      .all(auth.accountId, since) as { day: string; type: string; n: number }[];
    const totals: Record<string, number> = {};
    const daily: Record<string, Record<string, number>> = {};
    for (const r of rows) {
      totals[r.type] = (totals[r.type] ?? 0) + r.n;
      (daily[r.day] ??= {})[r.type] = r.n;
    }
    // Opens/clicks count unique emails; delivery counts per recipient.
    const unique = (type: string) =>
      (db.prepare('SELECT COUNT(DISTINCT email_id) AS n FROM email_events WHERE account_id = ? AND type = ? AND created_at >= ?').get(auth.accountId, type, since) as { n: number }).n;
    const delivered = (totals['email.delivered'] ?? 0) + (totals['email.sent'] ?? 0);
    const attempted = delivered + (totals['email.bounced'] ?? 0) + (totals['email.failed'] ?? 0);
    const rate = (n: number, d: number) => (d ? Math.round((n / d) * 10000) / 100 : 0);
    const uniqueOpens = unique('email.opened');
    const uniqueClicks = unique('email.clicked');
    const deliveredEmails = (db.prepare(
      "SELECT COUNT(DISTINCT email_id) AS n FROM email_events WHERE account_id = ? AND type IN ('email.delivered','email.sent') AND created_at >= ?",
    ).get(auth.accountId, since) as { n: number }).n;
    return {
      days,
      totals,
      rates: {
        delivery_rate: rate(delivered, attempted),
        bounce_rate: rate(totals['email.bounced'] ?? 0, attempted),
        complaint_rate: rate(totals['email.complained'] ?? 0, delivered),
        open_rate: rate(uniqueOpens, deliveredEmails),
        click_rate: rate(uniqueClicks, deliveredEmails),
      },
      daily: Object.entries(daily).map(([day, counts]) => ({ day, ...counts })),
    };
  });

  app.get('/v1/activity', async (req) => {
    const auth = authenticate(db, req);
    const q = req.query as { type?: string; limit?: string };
    const limit = Math.min(Math.max(Number(q.limit ?? 100), 1), 500);
    const rows = (q.type
      ? db.prepare('SELECT * FROM email_events WHERE account_id = ? AND type = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(auth.accountId, q.type, limit)
      : db.prepare('SELECT * FROM email_events WHERE account_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?').all(auth.accountId, limit)) as {
      id: string;
      email_id: string;
      type: string;
      recipient: string | null;
      data_json: string;
      created_at: string;
    }[];
    return { data: rows.map((r) => ({ id: r.id, email_id: r.email_id, type: r.type, recipient: r.recipient, data: parseJson(r.data_json, {}), created_at: r.created_at })) };
  });
}
