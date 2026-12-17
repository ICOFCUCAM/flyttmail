// API keys: "fm_" + 32 random bytes. Only a SHA-256 hash is stored; the key is shown once.
import { randomBytes } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { DB } from './db.ts';
import { DEFAULT_PLAN, PLANS, type Feature } from './config.ts';
import { ApiError, newId, now, sha256 } from './lib/util.ts';
import { recordFailedAuth } from './services/security.ts';

export type Permission = 'full' | 'sending';

export interface AuthContext {
  accountId: string;
  plan: string;
  keyId: string;
  permission: Permission;
  domainId: string | null;
}

export function createApiKey(db: DB, accountId: string, name: string, permission: Permission = 'full', domainId: string | null = null) {
  const token = `fm_${randomBytes(32).toString('base64url')}`;
  const id = newId('key');
  db.prepare('INSERT INTO api_keys (id, account_id, name, prefix, key_hash, permission, domain_id, created_at) VALUES (?,?,?,?,?,?,?,?)').run(
    id,
    accountId,
    name,
    token.slice(0, 10),
    sha256(token),
    permission,
    domainId,
    now(),
  );
  return { id, token, name, permission, domain_id: domainId };
}

/** Simple per-key token bucket, sized by plan. Per process; use a shared store when scaling out. */
const buckets = new Map<string, { tokens: number; at: number }>();

function rateLimit(keyId: string, perSecond: number): void {
  const t = Date.now();
  const burst = Math.max(10, perSecond * 2);
  const b = buckets.get(keyId) ?? { tokens: burst, at: t };
  b.tokens = Math.min(burst, b.tokens + ((t - b.at) / 1000) * perSecond);
  b.at = t;
  if (b.tokens < 1) {
    buckets.set(keyId, b);
    throw new ApiError(429, 'rate_limit_exceeded', `Too many requests: your plan allows ${perSecond} per second`);
  }
  b.tokens -= 1;
  buckets.set(keyId, b);
}

export function authenticate(db: DB, req: FastifyRequest, needs: Permission = 'full'): AuthContext {
  const header = req.headers.authorization ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  return authenticateToken(db, token, { method: req.method, ip: req.ip }, needs);
}

/** Shared by the HTTP API and the SMTP relay. */
export function authenticateToken(db: DB, token: string, client: { method: string; ip: string }, needs: Permission = 'full'): AuthContext {
  if (!token) throw new ApiError(401, 'missing_api_key', 'Send your API key as "Authorization: Bearer fm_..."');
  const row = db
    .prepare(
      `SELECT k.id, k.account_id, k.permission, k.domain_id, a.plan, a.status FROM api_keys k JOIN accounts a ON a.id = k.account_id
       WHERE k.key_hash = ? AND k.revoked_at IS NULL`,
    )
    .get(sha256(token)) as { id: string; account_id: string; permission: Permission; domain_id: string | null; plan: string; status: string } | undefined;
  if (!row) {
    recordFailedAuth(db, client.ip);
    throw new ApiError(401, 'invalid_api_key', 'API key is invalid or revoked');
  }
  // A suspended account can still read its data (to see why) but cannot change or send anything.
  if (row.status !== 'active' && client.method !== 'GET') {
    throw new ApiError(403, 'account_suspended', 'This account is suspended pending review; contact support');
  }
  if (needs === 'full' && row.permission !== 'full') throw new ApiError(403, 'forbidden', 'This API key can only send emails');
  rateLimit(row.id, PLANS[row.plan]?.requestsPerSecond ?? 2);
  db.prepare('UPDATE api_keys SET last_used_at = ? WHERE id = ?').run(now(), row.id);
  return { accountId: row.account_id, plan: row.plan, keyId: row.id, permission: row.permission, domainId: row.domain_id };
}

export function createAccount(db: DB, name: string, plan = DEFAULT_PLAN) {
  if (!PLANS[plan]) throw new ApiError(422, 'validation_error', `Unknown plan ${plan} (use ${Object.keys(PLANS).join(', ')})`);
  const id = newId('acc');
  db.prepare('INSERT INTO accounts (id, name, plan, created_at) VALUES (?,?,?,?)').run(id, name, plan, now());
  const key = createApiKey(db, id, 'Default key');
  return { account: { id, name, plan }, api_key: key };
}

export function requireFeature(auth: AuthContext, feature: Feature): void {
  if (!PLANS[auth.plan]?.features.includes(feature)) {
    throw new ApiError(403, 'plan_upgrade_required', `${feature} is not included in the ${PLANS[auth.plan]?.name ?? auth.plan} plan`);
  }
}
