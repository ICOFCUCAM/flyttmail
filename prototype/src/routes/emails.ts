import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../server.ts';
import { authenticate, requireFeature } from '../auth.ts';
import { transaction } from '../db.ts';
import { ApiError, parseJson } from '../lib/util.ts';
import {
  findByIdempotencyKey,
  getEmail,
  insertEmail,
  prepareEmail,
  publicEmail,
  reserveQuota,
  type EmailRow,
  type SendEmailInput,
} from '../services/emails.ts';
import { recordEvent } from '../services/events.ts';

export function emailRoutes(app: FastifyInstance, { db, config }: AppContext) {
  app.post('/v1/emails', async (req, reply) => {
    const auth = authenticate(db, req, 'sending');
    const key = (req.headers['idempotency-key'] as string | undefined)?.slice(0, 256) || null;
    if (key) {
      const existing = findByIdempotencyKey(db, auth.accountId, key);
      if (existing) return reply.code(200).send({ id: existing.id, status: existing.status, idempotent_replay: true });
    }
    const prepared = prepareEmail(db, config, auth.accountId, req.body as SendEmailInput, auth.domainId);
    if (prepared.scheduledAt) requireFeature(auth, 'scheduling');
    transaction(db, () => {
      reserveQuota(db, auth.accountId, auth.plan, 1);
      insertEmail(db, auth.accountId, prepared, { idempotencyKey: key });
    });
    return reply.code(202).send({ id: prepared.id, status: prepared.scheduledAt ? 'scheduled' : 'queued' });
  });

  app.post('/v1/emails/batch', async (req, reply) => {
    const auth = authenticate(db, req, 'sending');
    const body = req.body as SendEmailInput[];
    if (!Array.isArray(body) || body.length === 0 || body.length > 100) {
      throw new ApiError(422, 'validation_error', 'Send an array of 1 to 100 emails');
    }
    // Validate everything first so the batch is all-or-nothing.
    const prepared = body.map((e, i) => {
      try {
        return prepareEmail(db, config, auth.accountId, e, auth.domainId);
      } catch (err) {
        if (err instanceof ApiError) throw new ApiError(err.statusCode, err.code, `Email ${i}: ${err.message}`);
        throw err;
      }
    });
    if (prepared.some((p) => p.scheduledAt)) requireFeature(auth, 'scheduling');
    transaction(db, () => {
      reserveQuota(db, auth.accountId, auth.plan, prepared.length);
      for (const p of prepared) insertEmail(db, auth.accountId, p);
    });
    return reply.code(202).send({ data: prepared.map((p) => ({ id: p.id, status: p.scheduledAt ? 'scheduled' : 'queued' })) });
  });

  app.get('/v1/emails', async (req) => {
    const auth = authenticate(db, req);
    const q = req.query as { limit?: string; status?: string; before?: string; broadcast_id?: string };
    const limit = Math.min(Math.max(Number(q.limit ?? 50), 1), 100);
    const where = ['account_id = ?'];
    const args: (string | number)[] = [auth.accountId];
    if (q.status) (where.push('status = ?'), args.push(q.status));
    if (q.broadcast_id) (where.push('broadcast_id = ?'), args.push(q.broadcast_id));
    if (q.before) (where.push('created_at < ?'), args.push(q.before));
    const rows = db
      .prepare(`SELECT * FROM emails WHERE ${where.join(' AND ')} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, limit + 1) as unknown as EmailRow[];
    const page = rows.slice(0, limit);
    return { data: page.map(publicEmail), has_more: rows.length > limit, next_before: page.at(-1)?.created_at ?? null };
  });

  app.get('/v1/emails/:id', async (req) => {
    const auth = authenticate(db, req);
    const email = getEmail(db, auth.accountId, (req.params as { id: string }).id);
    const events = db.prepare('SELECT type, recipient, data_json, created_at FROM email_events WHERE email_id = ? ORDER BY created_at, rowid').all(email.id) as {
      type: string;
      recipient: string | null;
      data_json: string;
      created_at: string;
    }[];
    return {
      ...publicEmail(email),
      html: email.html,
      text: email.text,
      events: events.map((e) => ({ type: e.type, recipient: e.recipient, data: parseJson(e.data_json, {}), created_at: e.created_at })),
    };
  });

  app.patch('/v1/emails/:id', async (req) => {
    const auth = authenticate(db, req);
    const email = getEmail(db, auth.accountId, (req.params as { id: string }).id);
    if (email.status !== 'scheduled') throw new ApiError(409, 'not_scheduled', 'Only scheduled emails can be rescheduled');
    const at = new Date((req.body as { scheduled_at?: string })?.scheduled_at ?? '');
    if (Number.isNaN(at.getTime())) throw new ApiError(422, 'validation_error', '`scheduled_at` must be an ISO 8601 timestamp');
    db.prepare('UPDATE emails SET scheduled_at = ?, next_attempt_at = ? WHERE id = ?').run(at.toISOString(), at.toISOString(), email.id);
    return publicEmail(getEmail(db, auth.accountId, email.id));
  });

  app.post('/v1/emails/:id/cancel', async (req) => {
    const auth = authenticate(db, req);
    const email = getEmail(db, auth.accountId, (req.params as { id: string }).id);
    const res = db.prepare("UPDATE emails SET status = 'canceled' WHERE id = ? AND status IN ('scheduled','queued')").run(email.id);
    if (res.changes !== 1) throw new ApiError(409, 'not_cancelable', `An email that is ${email.status} cannot be canceled`);
    recordEvent(db, auth.accountId, email.id, 'email.canceled', null);
    return { id: email.id, status: 'canceled' };
  });
}
