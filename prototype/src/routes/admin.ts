// Operator API for tenant management: provisioning, plans, suspension review and security events.
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../server.ts';
import { createAccount } from '../auth.ts';
import { PLANS } from '../config.ts';
import { ApiError, now, parseJson, safeEqual } from '../lib/util.ts';
import { usageFor } from '../services/emails.ts';
import { securityEvent } from '../services/security.ts';
import { sign } from '../services/tracking.ts';
import { warmupStatus, dedicatedPools } from '../services/warmup.ts';
import { platformDkimRecord } from '../services/platform-dkim.ts';

export function adminRoutes(app: FastifyInstance, { db, config }: AppContext) {
  const requireAdmin = (req: FastifyRequest) => {
    const token = (req.headers.authorization ?? '').replace(/^Bearer /, '');
    if (!config.adminToken || !safeEqual(token, config.adminToken)) throw new ApiError(401, 'unauthorized', 'Admin token required');
  };

  app.get('/admin/plans', async (req) => {
    requireAdmin(req);
    return PLANS;
  });

  app.post('/admin/accounts', async (req, reply) => {
    requireAdmin(req);
    const { name, plan } = (req.body ?? {}) as { name?: string; plan?: string };
    if (!name) throw new ApiError(422, 'validation_error', '`name` is required');
    return reply.code(201).send(createAccount(db, name, plan));
  });

  app.get('/admin/accounts', async (req) => {
    requireAdmin(req);
    const rows = db.prepare('SELECT * FROM accounts ORDER BY created_at DESC').all() as { id: string }[];
    return { data: rows.map((a) => ({ ...a, usage: usageFor(db, a.id) })) };
  });

  app.patch('/admin/accounts/:id', async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    const body = (req.body ?? {}) as { plan?: string; status?: 'active' | 'suspended'; reason?: string };
    const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as { plan: string; status: string } | undefined;
    if (!acc) throw new ApiError(404, 'not_found', `Account ${id} not found`);
    if (body.plan && !PLANS[body.plan]) throw new ApiError(422, 'validation_error', `Unknown plan ${body.plan}`);
    if (body.plan && !PLANS[body.plan].features.includes('dedicated_ip') && [...dedicatedPools(db).values()].includes(id)) {
      throw new ApiError(409, 'dedicated_ip_assigned', `Plan ${body.plan} has no dedicated IPs: release this account's IP pools first (DELETE /admin/ip-pools/:pool)`);
    }
    if (body.status && !['active', 'suspended'].includes(body.status)) throw new ApiError(422, 'validation_error', 'status must be active or suspended');
    db.prepare('UPDATE accounts SET plan = ?, status = ?, suspended_reason = ? WHERE id = ?').run(
      body.plan ?? acc.plan,
      body.status ?? acc.status,
      (body.status ?? acc.status) === 'suspended' ? (body.reason ?? 'manual') : null,
      id,
    );
    if (body.status && body.status !== acc.status) {
      securityEvent(db, id, body.status === 'active' ? 'account.reinstated' : 'account.suspended', body.status === 'active' ? 'info' : 'critical', {
        reason: body.reason ?? 'manual',
        by: 'admin',
      });
    }
    return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
  });

  /** Drop the mail an account queued while it was suspended (e.g. confirmed spam run). */
  app.post('/admin/accounts/:id/purge-queue', async (req) => {
    requireAdmin(req);
    const { id } = req.params as { id: string };
    const res = db.prepare("UPDATE emails SET status = 'canceled' WHERE account_id = ? AND status IN ('queued','scheduled','deferred')").run(id);
    return { canceled: res.changes };
  });

  app.get('/admin/security-events', async (req) => {
    requireAdmin(req);
    const q = req.query as { account_id?: string; severity?: string };
    const rows = (q.account_id
      ? db.prepare('SELECT * FROM security_events WHERE account_id = ? ORDER BY created_at DESC LIMIT 500').all(q.account_id)
      : db.prepare('SELECT * FROM security_events ORDER BY created_at DESC LIMIT 500').all()) as { severity: string; details_json: string }[];
    return { data: rows.filter((r) => !q.severity || r.severity === q.severity).map((r) => ({ ...r, details: parseJson(r.details_json, {}) })) };
  });

  // FlyttMail's own DKIM key: the DNS record to publish (public key only).
  app.get('/admin/platform-dkim', async (req) => {
    requireAdmin(req);
    const p = config.platformDkim;
    return p ? { enabled: true, domain: p.domain, selector: p.selector, dns: platformDkimRecord(p) } : { enabled: false };
  });

  // IP warm-up: today's limit and use, and the last 30 days with the reason for each limit.
  app.get('/admin/warmup', async (req) => {
    requireAdmin(req);
    return warmupStatus(db, config.warmup);
  });

  // Dedicated IPs: which IP pools (WARMUP_IP_POOLS) belong to one account.
  app.get('/admin/ip-pools', async (req) => {
    requireAdmin(req);
    const owners = dedicatedPools(db);
    const name = (id: string) => (db.prepare('SELECT name FROM accounts WHERE id = ?').get(id) as { name: string } | undefined)?.name ?? null;
    return {
      enabled: config.warmup.ipPools.length > 0,
      data: config.warmup.ipPools.map((pool) => {
        const owner = owners.get(pool);
        return { pool, dedicated_to: owner ?? null, account_name: owner ? name(owner) : null };
      }),
      unconfigured: [...owners].filter(([p]) => !config.warmup.ipPools.includes(p)).map(([pool, account_id]) => ({ pool, account_id })),
    };
  });

  app.put('/admin/ip-pools/:pool', async (req) => {
    requireAdmin(req);
    const { pool } = req.params as { pool: string };
    const { account_id } = (req.body ?? {}) as { account_id?: string };
    const pools = config.warmup.ipPools;
    if (pools.length === 0) throw new ApiError(409, 'ip_pools_off', 'Dedicated IPs need several IP pools (WARMUP_IP_POOLS)');
    if (!pools.includes(pool)) throw new ApiError(404, 'not_found', `IP pool ${pool} is not in WARMUP_IP_POOLS (${pools.join(', ')})`);
    if (!account_id) throw new ApiError(422, 'validation_error', '`account_id` is required');
    const acc = db.prepare('SELECT plan FROM accounts WHERE id = ?').get(account_id) as { plan: string } | undefined;
    if (!acc) throw new ApiError(404, 'not_found', `Account ${account_id} not found`);
    if (!PLANS[acc.plan]?.features.includes('dedicated_ip')) {
      throw new ApiError(403, 'feature_not_in_plan', `Plan ${acc.plan} has no dedicated IPs (needs a plan with dedicated_ip)`);
    }
    const owners = dedicatedPools(db);
    const owner = owners.get(pool);
    if (owner && owner !== account_id) throw new ApiError(409, 'pool_taken', `IP pool ${pool} is dedicated to ${owner}`);
    if (!owner && pools.filter((p) => !owners.has(p) && p !== pool).length === 0) {
      throw new ApiError(409, 'last_shared_pool', `IP pool ${pool} is the last shared one: every other account's mail would have no IP`);
    }
    if (!owner) {
      db.prepare('INSERT INTO ip_pool_accounts (pool, account_id, assigned_at) VALUES (?,?,?)').run(pool, account_id, now());
      securityEvent(db, account_id, 'account.dedicated_ip_assigned', 'info', { pool, by: 'admin' });
    }
    return { pool, dedicated_to: account_id };
  });

  app.delete('/admin/ip-pools/:pool', async (req) => {
    requireAdmin(req);
    const { pool } = req.params as { pool: string };
    const owner = dedicatedPools(db).get(pool);
    if (!owner) throw new ApiError(404, 'not_found', `IP pool ${pool} is not dedicated to any account`);
    db.prepare('DELETE FROM ip_pool_accounts WHERE pool = ?').run(pool);
    securityEvent(db, owner, 'account.dedicated_ip_released', 'info', { pool, by: 'admin' });
    return { pool, dedicated_to: null };
  });

  app.get('/admin/feedback-url', async (req) => {
    requireAdmin(req);
    return {
      ses_sns_endpoint: `${config.publicUrl}/feedback/ses/${sign(config.signingSecret, 'ses-feedback')}`,
      // Put this in /etc/flyttmail/feedback-url on each MTA host (infrastructure/mta/README.md).
      mta_feedback_url: `${config.publicUrl}/feedback/mta/${sign(config.signingSecret, 'mta-feedback')}`,
    };
  });
}
