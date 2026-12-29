// Template studio, audiences/contacts, broadcasts, automations and event triggers.
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../server.ts';
import { authenticate, requireFeature } from '../auth.ts';
import { transaction } from '../db.ts';
import { ApiError, newId, now, parseAddress, parseJson } from '../lib/util.ts';
import { STARTERS } from '../services/starters.ts';
import { createTemplate, getTemplate, getTemplateVersion, renderTemplate, updateTemplate, type TemplateRow } from '../services/templates.ts';
import { getAudience, publicContact, upsertContact, type ContactRow } from '../services/contacts.ts';
import { getBroadcast, publicBroadcast, segmentContacts, type BroadcastRow } from '../services/broadcasts.ts';
import { validateConditions } from '../services/segments.ts';
import { startAutomations, validateSteps } from '../services/automations.ts';
import { findSendingDomain } from '../services/domains.ts';
import { domainOf } from '../lib/util.ts';

type IdParams = { id: string };

function publicTemplate(t: TemplateRow) {
  return { id: t.id, name: t.name, subject: t.subject, html: t.html, text: t.text, version: t.version, created_at: t.created_at, updated_at: t.updated_at };
}

export function contentRoutes(app: FastifyInstance, { db, config }: AppContext) {
  // ---- Templates ----------------------------------------------------------------------------
  app.post('/v1/templates', async (req, reply) => {
    const auth = authenticate(db, req);
    const body = (req.body ?? {}) as { name?: string; subject?: string; html?: string; text?: string };
    if (!body.name) throw new ApiError(422, 'validation_error', '`name` is required');
    return reply.code(201).send(publicTemplate(createTemplate(db, auth.accountId, body as { name: string })));
  });

  app.get('/v1/templates', async (req) => {
    const auth = authenticate(db, req);
    const rows = db.prepare('SELECT * FROM templates WHERE account_id = ? ORDER BY name').all(auth.accountId) as unknown as TemplateRow[];
    return { data: rows.map(publicTemplate) };
  });

  // Ready-made designs to start a template from (three styles for welcome, receipt and password-reset emails).
  app.get('/v1/template-starters', async (req) => {
    authenticate(db, req);
    return { object: 'list', data: STARTERS };
  });

  app.get('/v1/templates/:id', async (req) => {
    const auth = authenticate(db, req);
    return publicTemplate(getTemplate(db, auth.accountId, (req.params as IdParams).id));
  });

  app.patch('/v1/templates/:id', async (req) => {
    const auth = authenticate(db, req);
    return publicTemplate(updateTemplate(db, auth.accountId, (req.params as IdParams).id, (req.body ?? {}) as Record<string, string>));
  });

  app.get('/v1/templates/:id/versions', async (req) => {
    const auth = authenticate(db, req);
    const t = getTemplate(db, auth.accountId, (req.params as IdParams).id);
    return { data: db.prepare('SELECT version, subject, html, text, created_at FROM template_versions WHERE template_id = ? ORDER BY version DESC').all(t.id) };
  });

  app.post('/v1/templates/:id/preview', async (req) => {
    const auth = authenticate(db, req);
    const t = getTemplate(db, auth.accountId, (req.params as IdParams).id);
    const body = (req.body ?? {}) as { variables?: Record<string, unknown>; version?: number };
    return renderTemplate(body.version ? getTemplateVersion(db, t.id, body.version) : t, body.variables ?? {});
  });

  app.delete('/v1/templates/:id', async (req) => {
    const auth = authenticate(db, req);
    const t = getTemplate(db, auth.accountId, (req.params as IdParams).id);
    db.prepare('DELETE FROM templates WHERE id = ?').run(t.id);
    return { id: t.id, deleted: true };
  });

  // ---- Audiences & contacts -----------------------------------------------------------------
  app.post('/v1/audiences', async (req, reply) => {
    const auth = authenticate(db, req);
    const { name } = (req.body ?? {}) as { name?: string };
    if (!name) throw new ApiError(422, 'validation_error', '`name` is required');
    const id = newId('aud');
    db.prepare('INSERT INTO audiences (id, account_id, name, created_at) VALUES (?,?,?,?)').run(id, auth.accountId, name, now());
    return reply.code(201).send({ id, name });
  });

  app.get('/v1/audiences', async (req) => {
    const auth = authenticate(db, req);
    return {
      data: db
        .prepare(
          `SELECT a.id, a.name, a.created_at, COUNT(c.id) AS contacts, COALESCE(SUM(c.unsubscribed), 0) AS unsubscribed
           FROM audiences a LEFT JOIN contacts c ON c.audience_id = a.id WHERE a.account_id = ? GROUP BY a.id ORDER BY a.created_at`,
        )
        .all(auth.accountId),
    };
  });

  app.delete('/v1/audiences/:id', async (req) => {
    const auth = authenticate(db, req);
    const a = getAudience(db, auth.accountId, (req.params as IdParams).id);
    const used = db.prepare("SELECT COUNT(*) AS n FROM broadcasts WHERE audience_id = ? AND status IN ('queued','sending')").get(a.id) as { n: number };
    if (used.n) throw new ApiError(409, 'conflict', 'A broadcast to this audience is in progress');
    db.prepare('DELETE FROM broadcasts WHERE audience_id = ?').run(a.id);
    db.prepare('DELETE FROM audiences WHERE id = ?').run(a.id);
    return { id: a.id, deleted: true };
  });

  app.post('/v1/audiences/:id/contacts', async (req, reply) => {
    const auth = authenticate(db, req);
    const { contact, created } = upsertContact(db, auth.accountId, (req.params as IdParams).id, req.body as { email: string });
    return reply.code(created ? 201 : 200).send(publicContact(contact));
  });

  /** Bulk import: up to 10 000 contacts per call, upserted by email. */
  app.post('/v1/audiences/:id/contacts/import', async (req) => {
    const auth = authenticate(db, req);
    const { contacts } = (req.body ?? {}) as { contacts?: { email: string }[] };
    if (!Array.isArray(contacts) || contacts.length > 10_000) throw new ApiError(422, 'validation_error', 'Send `contacts`: an array of up to 10 000');
    const errors: { index: number; error: string }[] = [];
    let created = 0;
    let updated = 0;
    transaction(db, () => {
      contacts.forEach((c, index) => {
        try {
          const r = upsertContact(db, auth.accountId, (req.params as IdParams).id, c);
          r.created ? created++ : updated++;
        } catch (err) {
          if (err instanceof ApiError && err.code === 'not_found') throw err;
          errors.push({ index, error: (err as Error).message });
        }
      });
    });
    return { created, updated, errors };
  });

  app.get('/v1/audiences/:id/contacts', async (req) => {
    const auth = authenticate(db, req);
    const a = getAudience(db, auth.accountId, (req.params as IdParams).id);
    const rows = db.prepare('SELECT * FROM contacts WHERE audience_id = ? ORDER BY created_at DESC LIMIT 1000').all(a.id) as unknown as ContactRow[];
    return { data: rows.map(publicContact) };
  });

  app.patch('/v1/audiences/:aid/contacts/:id', async (req) => {
    const auth = authenticate(db, req);
    const { aid, id } = req.params as { aid: string; id: string };
    const existing = db.prepare('SELECT * FROM contacts WHERE id = ? AND audience_id = ? AND account_id = ?').get(id, aid, auth.accountId) as ContactRow | undefined;
    if (!existing) throw new ApiError(404, 'not_found', `Contact ${id} not found`);
    const { contact } = upsertContact(db, auth.accountId, aid, { ...(req.body as object), email: existing.email });
    return publicContact(contact);
  });

  app.delete('/v1/audiences/:aid/contacts/:id', async (req) => {
    const auth = authenticate(db, req);
    const { aid, id } = req.params as { aid: string; id: string };
    const res = db.prepare('DELETE FROM contacts WHERE id = ? AND audience_id = ? AND account_id = ?').run(id, aid, auth.accountId);
    if (res.changes !== 1) throw new ApiError(404, 'not_found', `Contact ${id} not found`);
    return { id, deleted: true };
  });

  // ---- Broadcasts ---------------------------------------------------------------------------
  function checkFrom(accountId: string, from: string) {
    const domain = findSendingDomain(db, accountId, domainOf(parseAddress(from).address));
    if (!config.allowUnverifiedDomains && domain?.status !== 'verified') {
      throw new ApiError(403, 'domain_not_verified', 'Broadcasts must be sent from a verified domain');
    }
  }

  app.post('/v1/broadcasts', async (req, reply) => {
    const auth = authenticate(db, req);
    requireFeature(auth, 'broadcasts');
    const b = (req.body ?? {}) as { name?: string; audience_id?: string; from?: string; reply_to?: string; subject?: string; html?: string; text?: string; segment?: unknown };
    if (!b.audience_id || !b.from || !b.subject || !(b.html || b.text)) {
      throw new ApiError(422, 'validation_error', 'audience_id, from, subject and html or text are required');
    }
    getAudience(db, auth.accountId, b.audience_id);
    checkFrom(auth.accountId, b.from);
    const segment = validateConditions(b.segment);
    const id = newId('bc');
    db.prepare(
      'INSERT INTO broadcasts (id, account_id, audience_id, name, from_addr, reply_to, subject, html, text, segment_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    ).run(id, auth.accountId, b.audience_id, b.name ?? b.subject, b.from, b.reply_to ?? null, b.subject, b.html ?? null, b.text ?? null, JSON.stringify(segment), now());
    return reply.code(201).send(publicBroadcast(getBroadcast(db, auth.accountId, id)));
  });

  app.get('/v1/broadcasts', async (req) => {
    const auth = authenticate(db, req);
    const rows = db.prepare('SELECT * FROM broadcasts WHERE account_id = ? ORDER BY created_at DESC').all(auth.accountId) as unknown as BroadcastRow[];
    return { data: rows.map(publicBroadcast) };
  });

  app.get('/v1/broadcasts/:id', async (req) => {
    const auth = authenticate(db, req);
    const b = getBroadcast(db, auth.accountId, (req.params as IdParams).id);
    const stats = db
      .prepare('SELECT e.type, COUNT(DISTINCT e.email_id) AS n FROM email_events e JOIN emails m ON m.id = e.email_id WHERE m.broadcast_id = ? GROUP BY e.type')
      .all(b.id) as { type: string; n: number }[];
    const audienceSize = b.status === 'draft' ? segmentContacts(db, auth.accountId, b.audience_id, parseJson(b.segment_json, [])).length : undefined;
    return { ...publicBroadcast(b), estimated_recipients: audienceSize, stats: Object.fromEntries(stats.map((s) => [s.type, s.n])) };
  });

  app.patch('/v1/broadcasts/:id', async (req) => {
    const auth = authenticate(db, req);
    const b = getBroadcast(db, auth.accountId, (req.params as IdParams).id);
    if (b.status !== 'draft') throw new ApiError(409, 'conflict', 'Only draft broadcasts can be edited');
    const body = (req.body ?? {}) as Partial<{ name: string; from: string; reply_to: string; subject: string; html: string; text: string; segment: unknown }>;
    if (body.from) checkFrom(auth.accountId, body.from);
    db.prepare('UPDATE broadcasts SET name = ?, from_addr = ?, reply_to = ?, subject = ?, html = ?, text = ?, segment_json = ? WHERE id = ?').run(
      body.name ?? b.name,
      body.from ?? b.from_addr,
      body.reply_to ?? b.reply_to,
      body.subject ?? b.subject,
      body.html ?? b.html,
      body.text ?? b.text,
      body.segment === undefined ? b.segment_json : JSON.stringify(validateConditions(body.segment)),
      b.id,
    );
    return publicBroadcast(getBroadcast(db, auth.accountId, b.id));
  });

  app.post('/v1/broadcasts/:id/send', async (req) => {
    const auth = authenticate(db, req);
    const b = getBroadcast(db, auth.accountId, (req.params as IdParams).id);
    if (b.status !== 'draft') throw new ApiError(409, 'conflict', `Broadcast is already ${b.status}`);
    const at = (req.body as { scheduled_at?: string } | undefined)?.scheduled_at;
    const when = at ? new Date(at) : null;
    if (when && Number.isNaN(when.getTime())) throw new ApiError(422, 'validation_error', '`scheduled_at` must be an ISO 8601 timestamp');
    db.prepare("UPDATE broadcasts SET status = 'queued', scheduled_at = ? WHERE id = ?").run(when?.toISOString() ?? null, b.id);
    return publicBroadcast(getBroadcast(db, auth.accountId, b.id));
  });

  app.post('/v1/broadcasts/:id/cancel', async (req) => {
    const auth = authenticate(db, req);
    const b = getBroadcast(db, auth.accountId, (req.params as IdParams).id);
    if (b.status === 'queued') {
      db.prepare("UPDATE broadcasts SET status = 'draft', scheduled_at = NULL WHERE id = ?").run(b.id);
    } else if (b.status === 'sent') {
      // Stop the part of a large send that is still queued.
      db.prepare("UPDATE emails SET status = 'canceled' WHERE broadcast_id = ? AND status IN ('queued','scheduled','deferred')").run(b.id);
      db.prepare("UPDATE broadcasts SET status = 'canceled' WHERE id = ?").run(b.id);
    } else {
      throw new ApiError(409, 'conflict', `A ${b.status} broadcast cannot be canceled`);
    }
    return publicBroadcast(getBroadcast(db, auth.accountId, b.id));
  });

  app.delete('/v1/broadcasts/:id', async (req) => {
    const auth = authenticate(db, req);
    const b = getBroadcast(db, auth.accountId, (req.params as IdParams).id);
    if (b.status !== 'draft') throw new ApiError(409, 'conflict', 'Only draft broadcasts can be deleted');
    db.prepare('DELETE FROM broadcasts WHERE id = ?').run(b.id);
    return { id: b.id, deleted: true };
  });

  // ---- Automations --------------------------------------------------------------------------
  app.post('/v1/automations', async (req, reply) => {
    const auth = authenticate(db, req);
    requireFeature(auth, 'automations');
    const body = (req.body ?? {}) as { name?: string; trigger?: { type?: string; event?: string; audience_id?: string }; steps?: unknown; enabled?: boolean };
    if (!body.name) throw new ApiError(422, 'validation_error', '`name` is required');
    const type = body.trigger?.type;
    let value: string | null = null;
    if (type === 'event') {
      if (!body.trigger?.event) throw new ApiError(422, 'validation_error', 'An event trigger needs `event`');
      value = body.trigger.event;
    } else if (type === 'contact.created') {
      if (body.trigger?.audience_id) value = getAudience(db, auth.accountId, body.trigger.audience_id).id;
    } else {
      throw new ApiError(422, 'validation_error', 'trigger.type must be event or contact.created');
    }
    const steps = validateSteps(body.steps);
    for (const s of steps) if (s.type === 'send') (getTemplate(db, auth.accountId, s.template), checkFrom(auth.accountId, s.from));
    const id = newId('aut');
    db.prepare('INSERT INTO automations (id, account_id, name, trigger_type, trigger_value, steps_json, enabled, created_at) VALUES (?,?,?,?,?,?,?,?)').run(
      id,
      auth.accountId,
      body.name,
      type,
      value,
      JSON.stringify(steps),
      body.enabled === false ? 0 : 1,
      now(),
    );
    return reply.code(201).send({ id, name: body.name, trigger: { type, value }, steps, enabled: body.enabled !== false });
  });

  app.get('/v1/automations', async (req) => {
    const auth = authenticate(db, req);
    const rows = db
      .prepare(
        `SELECT a.*, (SELECT COUNT(*) FROM automation_runs r WHERE r.automation_id = a.id AND r.status = 'active') AS active_runs,
                (SELECT COUNT(*) FROM automation_runs r WHERE r.automation_id = a.id AND r.status = 'completed') AS completed_runs,
                (SELECT COUNT(*) FROM automation_runs r WHERE r.automation_id = a.id AND r.status = 'failed') AS failed_runs
         FROM automations a WHERE a.account_id = ? ORDER BY a.created_at`,
      )
      .all(auth.accountId) as Record<string, unknown>[];
    return {
      data: rows.map((a) => ({
        id: a.id,
        name: a.name,
        trigger: { type: a.trigger_type, value: a.trigger_value },
        steps: parseJson(a.steps_json as string, []),
        enabled: Boolean(a.enabled),
        runs: { active: a.active_runs, completed: a.completed_runs, failed: a.failed_runs },
        created_at: a.created_at,
      })),
    };
  });

  app.patch('/v1/automations/:id', async (req) => {
    const auth = authenticate(db, req);
    const { enabled } = (req.body ?? {}) as { enabled?: boolean };
    const res = db.prepare('UPDATE automations SET enabled = ? WHERE id = ? AND account_id = ?').run(enabled ? 1 : 0, (req.params as IdParams).id, auth.accountId);
    if (res.changes !== 1) throw new ApiError(404, 'not_found', 'Automation not found');
    return { id: (req.params as IdParams).id, enabled: Boolean(enabled) };
  });

  app.delete('/v1/automations/:id', async (req) => {
    const auth = authenticate(db, req);
    const res = db.prepare('DELETE FROM automations WHERE id = ? AND account_id = ?').run((req.params as IdParams).id, auth.accountId);
    if (res.changes !== 1) throw new ApiError(404, 'not_found', 'Automation not found');
    return { id: (req.params as IdParams).id, deleted: true };
  });

  /** Track an event from your app (e.g. "user.signed_up", "password_reset_requested") to trigger automations. */
  app.post('/v1/events', async (req, reply) => {
    const auth = authenticate(db, req, 'sending');
    requireFeature(auth, 'automations');
    const body = (req.body ?? {}) as { name?: string; email?: string; data?: Record<string, unknown> };
    if (!body.name) throw new ApiError(422, 'validation_error', '`name` is required');
    const email = parseAddress(body.email ?? '').address;
    const runs = startAutomations(db, auth.accountId, 'event', body.name, email, body.data ?? {});
    return reply.code(202).send({ event: body.name, email, automation_runs: runs });
  });
}
