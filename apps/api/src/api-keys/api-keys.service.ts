import { randomBytes } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { FULL_ACCESS, SEND_SCOPE, sha256, type AuthContext } from '../auth/auth.ts';
import { ApiError, notFound, validationFailed, type FieldProblem } from '../common/errors.ts';
import { securityEvent } from '../common/security-events.ts';
import { objectBody, pageQuery, UUID } from '../common/validate.ts';
import { CONFIG, Database } from '../database.ts';
import type { ApiConfig } from '../config.ts';

export type Permission = 'full' | 'sending';

export interface NewKey {
  name: string;
  permission: Permission;
  domainId: string | null;
  expiresAt: string | null;
}

interface KeyRow {
  id: string;
  name: string;
  prefix: string;
  domain_id: string | null;
  status: 'active' | 'suspended';
  suspended_until: Date | null;
  expires_at: Date | null;
  created_at: Date;
  last_used_at: Date | null;
  scopes: string[];
}

const SELECT_KEY = `SELECT k.id, k.name, k.prefix, k.domain_id, k.status, k.suspended_until, k.expires_at, k.created_at, k.last_used_at,
  coalesce(array_agg(s.scope) FILTER (WHERE s.scope IS NOT NULL), '{}') AS scopes
  FROM api_keys k LEFT JOIN api_scopes s ON s.api_key_id = k.id`;

/** The contract's ApiKey object. A suspension that has run out shows as active. */
function present(k: KeyRow) {
  const suspended = k.status === 'suspended' && (k.suspended_until === null || k.suspended_until > new Date());
  return {
    object: 'api_key' as const,
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    permission: (k.scopes.includes(FULL_ACCESS) ? 'full' : 'sending') as Permission,
    domain_id: k.domain_id,
    status: suspended ? ('suspended' as const) : ('active' as const),
    expires_at: k.expires_at,
    created_at: k.created_at,
    last_used_at: k.last_used_at,
  };
}

@Injectable()
export class ApiKeysService {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: ApiConfig,
  ) {}

  /** Validates POST /v1/api-keys. */
  parseNewKey(body: unknown): NewKey {
    const b = objectBody(body, ['name', 'permission', 'domain_id', 'expires_at']);
    const problems: FieldProblem[] = [];
    if (typeof b.name !== 'string' || b.name.trim().length === 0 || b.name.length > 100) problems.push({ field: 'name', message: 'must be 1 to 100 characters' });
    const permission = b.permission ?? 'full';
    if (permission !== 'full' && permission !== 'sending') problems.push({ field: 'permission', message: 'must be full or sending' });
    if (b.domain_id !== undefined && (typeof b.domain_id !== 'string' || !UUID.test(b.domain_id))) problems.push({ field: 'domain_id', message: 'must be a domain id' });
    let expiresAt: string | null = null;
    if (b.expires_at !== undefined) {
      const t = typeof b.expires_at === 'string' && /^\d{4}-\d\d-\d\dT/.test(b.expires_at) ? Date.parse(b.expires_at) : NaN;
      if (Number.isNaN(t)) problems.push({ field: 'expires_at', message: 'must be an ISO 8601 date-time' });
      else if (t <= Date.now()) problems.push({ field: 'expires_at', message: 'must be in the future' });
      else expiresAt = new Date(t).toISOString();
    }
    if (problems.length > 0) throw validationFailed(problems);
    return { name: (b.name as string).trim(), permission: permission as Permission, domainId: (b.domain_id as string | undefined) ?? null, expiresAt };
  }

  /**
   * Creates a key in the caller's transaction (a tenant transaction, or the service role's when an operator
   * provisions an organization). Returns the token once; only its SHA-256 is stored.
   */
  async insert(client: pg.PoolClient, organizationId: string, key: NewKey) {
    const prefix = `fm_${this.config.tokenEnvironment}_${randomBytes(4).toString('hex')}`;
    const token = `${prefix}_${randomBytes(24).toString('base64url')}`;
    // A deleted domain (migration 0007) is still a row, but no longer one a key can be restricted to.
    if (key.domainId && (await client.query('SELECT 1 FROM flyttmail.domains WHERE id = $1 AND organization_id = $2 AND deleted_at IS NOT NULL', [key.domainId, organizationId])).rowCount)
      throw validationFailed([{ field: 'domain_id', message: 'no such domain in this organization' }]);
    let id: string;
    try {
      const r = await client.query<{ id: string }>(
        'INSERT INTO flyttmail.api_keys (organization_id, name, prefix, key_hash, domain_id, expires_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
        [organizationId, key.name, prefix, sha256(token), key.domainId, key.expiresAt],
      );
      id = r.rows[0].id;
    } catch (err) {
      // The composite foreign key (domain_id, organization_id): unknown, or another organization's domain.
      if ((err as { code?: string }).code === '23503') throw validationFailed([{ field: 'domain_id', message: 'no such domain in this organization' }]);
      throw err;
    }
    await client.query('INSERT INTO flyttmail.api_scopes (organization_id, api_key_id, scope) VALUES ($1,$2,$3)', [
      organizationId,
      id,
      key.permission === 'full' ? FULL_ACCESS : SEND_SCOPE,
    ]);
    await securityEvent(client, organizationId, 'api_key.created', 'info', { api_key_id: id, prefix, permission: key.permission });
    const row = await client.query<KeyRow>(`${SELECT_KEY} WHERE k.id = $1 GROUP BY k.id`, [id]);
    return { ...present(row.rows[0]), token };
  }

  create(auth: AuthContext, body: unknown) {
    const key = this.parseNewKey(body);
    return this.db.tenant(auth.organizationId, async (c) => {
      return this.insert(c, auth.organizationId, key);
    });
  }

  /** Active and suspended keys, newest first, paged by id (contract: limit, after, before). */
  list(auth: AuthContext, query: Record<string, unknown>) {
    const page = pageQuery(query);
    return this.db.tenant(auth.organizationId, async (c) => {
      const cursorId = page.after ?? page.before;
      const where = ["k.status <> 'revoked'"];
      const params: unknown[] = [];
      if (cursorId) {
        const found = (await c.query("SELECT 1 FROM api_keys WHERE id = $1 AND status <> 'revoked'", [cursorId])).rowCount;
        if (!found) throw validationFailed([{ field: page.after ? 'after' : 'before', message: 'no such key' }]);
        // Compared in SQL: a JS Date would drop the timestamp's microseconds and return the cursor row itself.
        params.push(cursorId);
        where.push(`(k.created_at, k.id) ${page.after ? '<' : '>'} (SELECT created_at, id FROM api_keys WHERE id = $1)`);
      }
      params.push(page.limit + 1);
      const order = page.before ? 'ASC' : 'DESC';
      const rows = (
        await c.query<KeyRow>(
          `${SELECT_KEY} WHERE ${where.join(' AND ')} GROUP BY k.id ORDER BY k.created_at ${order}, k.id ${order} LIMIT $${params.length}`,
          params,
        )
      ).rows;
      const hasMore = rows.length > page.limit;
      const data = rows.slice(0, page.limit);
      if (page.before) data.reverse();
      return { object: 'list' as const, has_more: hasMore, data: data.map(present) };
    });
  }

  revoke(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('API key');
    if (id === auth.apiKeyId) throw new ApiError(409, 'invalid_state', 'An API key cannot revoke itself; use another full-access key');
    return this.db.tenant(auth.organizationId, async (c) => {
      const r = await c.query<{ prefix: string }>(
        "UPDATE api_keys SET status = 'revoked', revoked_at = now() WHERE id = $1 AND status <> 'revoked' RETURNING prefix",
        [id],
      );
      // Another organization's key is invisible under RLS: the same 404 as an unknown one, never 403.
      if (r.rowCount === 0) throw notFound('API key');
      await securityEvent(c, auth.organizationId, 'api_key.revoked', 'info', { api_key_id: id, prefix: r.rows[0].prefix, by_api_key_id: auth.apiKeyId });
      return { object: 'api_key' as const, id, deleted: true as const };
    });
  }
}
