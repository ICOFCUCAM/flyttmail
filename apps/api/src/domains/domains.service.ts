import { randomBytes } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import type pg from 'pg';
import {
  buildRecords,
  DOMAIN_COLUMNS,
  loadRecords,
  lookUp,
  newDkimKey,
  normalizeDomain,
  presentDomain,
  recordCheck,
  RETURN_PATH_SUBDOMAIN,
  type DomainRow,
} from '@flyttmail/domains';
import type { AuthContext } from '../auth/auth.ts';
import { ApiError, notFound, validationFailed, type FieldProblem } from '../common/errors.ts';
import { securityEvent } from '../common/security-events.ts';
import { objectBody, pageQuery, UUID } from '../common/validate.ts';
import type { ApiConfig } from '../config.ts';
import { CONFIG, Database } from '../database.ts';

// Sending domains (WP 1.2; contract operations createDomain … verifyDomain), ported from the prototype's
// routes/platform.ts and services/domains.ts. The DKIM private key goes to the secret store (S-09); the database keeps
// its reference and the public key. Checks are shared with the scheduler's daily re-check (packages/domains).

@Injectable()
export class DomainsService {
  private readonly log = new Logger('Domains');
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: ApiConfig,
  ) {}

  private async one(c: pg.PoolClient, id: string) {
    const d = (await c.query<DomainRow>(`SELECT ${DOMAIN_COLUMNS} FROM domains WHERE id = $1 AND deleted_at IS NULL`, [id])).rows[0];
    if (!d) throw notFound('Domain');
    return d;
  }

  async create(auth: AuthContext, body: unknown) {
    const b = objectBody(body, ['name', 'return_path_subdomain']);
    const problems: FieldProblem[] = [];
    const name = normalizeDomain(b.name);
    if (b.name === undefined) problems.push({ field: 'name', message: 'is required' });
    else if (!name) problems.push({ field: 'name', message: 'must be a domain name you own, such as example.com' });
    const returnPath = b.return_path_subdomain ?? 'bounces';
    if (typeof returnPath !== 'string' || !RETURN_PATH_SUBDOMAIN.test(returnPath)) problems.push({ field: 'return_path_subdomain', message: 'must be one DNS label: lower-case letters, digits and inner hyphens' });
    if (problems.length > 0) throw validationFailed(problems);
    if (!this.config.secrets) throw new ApiError(503, 'service_unavailable', 'DKIM keys need the secret store, which is not configured');
    const org = auth.organizationId;
    // Checked before the key is written, so a refused request leaves nothing in the store.
    await this.db.tenant(org, async (c) => {
      const p = (await c.query<{ name: string; max_domains: number | null }>('SELECT p.name, p.max_domains FROM organizations o JOIN plans p ON p.id = o.plan_id')).rows[0]!;
      const n = (await c.query<{ n: number }>('SELECT count(*)::int AS n FROM domains WHERE deleted_at IS NULL')).rows[0]!.n;
      if (p.max_domains !== null && n >= p.max_domains)
        throw new ApiError(403, 'forbidden', `The ${p.name} plan allows ${p.max_domains} domain${p.max_domains === 1 ? '' : 's'}`, [{ reason_code: 'domain_limit', message: 'delete a domain or change plan' }]);
      if ((await c.query('SELECT 1 FROM domains WHERE domain_name = $1 AND deleted_at IS NULL', [name])).rowCount) throw new ApiError(409, 'already_exists', `${name} is already one of this organization's domains`);
    });
    const key = newDkimKey();
    const ref = `${this.config.dkimSecretPrefix}/${org}/${name}/${key.selector}-${randomBytes(4).toString('hex')}`;
    await this.config.secrets.put(ref, { private_key: key.privateKeyPem });
    try {
      return await this.db.tenant(org, async (c) => {
        let d: DomainRow;
        try {
          d = (
            await c.query<DomainRow>(
              `INSERT INTO domains (organization_id, domain_name, dkim_selector, dkim_public_key, dkim_private_key_ref, return_path_subdomain, next_check_at)
               VALUES ($1, $2, $3, $4, $5, $6, now() + interval '10 minutes') RETURNING ${DOMAIN_COLUMNS}`,
              [org, name, key.selector, key.publicKeyPem, ref, returnPath],
            )
          ).rows[0]!;
        } catch (err) {
          // Two requests adding the same name at once: the unique index decides.
          if ((err as { code?: string }).code === '23505') throw new ApiError(409, 'already_exists', `${name} is already one of this organization's domains`);
          throw err;
        }
        const records = buildRecords(this.config.dns, name!, key.selector, key.publicKeyPem, returnPath as string);
        for (const r of records)
          await c.query('INSERT INTO dns_records (organization_id, domain_id, purpose, record_type, name, value, priority, required) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [
            org,
            d.id,
            r.purpose,
            r.type,
            r.name,
            r.value,
            r.priority ?? null,
            r.required,
          ]);
        await securityEvent(c, org, 'domain.created', 'info', { domain_id: d.id, domain: name, dkim_selector: key.selector });
        return presentDomain(d, records);
      });
    } catch (err) {
      await this.forget(ref);
      throw err;
    }
  }

  private async forget(ref: string) {
    await this.config.secrets?.delete(ref).catch((err: Error) => this.log.warn(`could not delete a DKIM key: ${err.message}`));
  }

  list(auth: AuthContext, query: Record<string, unknown>) {
    const page = pageQuery(query);
    return this.db.tenant(auth.organizationId, async (c) => {
      const where = ['deleted_at IS NULL'];
      const p: unknown[] = [];
      const cursor = page.after ?? page.before;
      if (cursor) {
        p.push(cursor);
        if (!(await c.query('SELECT 1 FROM domains WHERE id = $1 AND deleted_at IS NULL', p)).rowCount) throw validationFailed([{ field: page.after ? 'after' : 'before', message: 'no such domain' }]);
        where.push(`(created_at, id) ${page.after ? '<' : '>'} (SELECT created_at, id FROM domains WHERE id = $1)`);
      }
      p.push(page.limit + 1);
      const order = page.before ? 'ASC' : 'DESC';
      const rows = (await c.query<DomainRow>(`SELECT ${DOMAIN_COLUMNS} FROM domains WHERE ${where.join(' AND ')} ORDER BY created_at ${order}, id ${order} LIMIT $${p.length}`, p)).rows;
      const data = rows.slice(0, page.limit);
      if (page.before) data.reverse();
      const out = [];
      for (const d of data) out.push(presentDomain(d, await loadRecords(c, d.organization_id, d.id)));
      return { object: 'list' as const, has_more: rows.length > page.limit, data: out };
    });
  }

  get(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Domain');
    return this.db.tenant(auth.organizationId, async (c) => {
      const d = await this.one(c, id);
      return presentDomain(d, await loadRecords(c, d.organization_id, d.id));
    });
  }

  update(auth: AuthContext, id: string, body: unknown) {
    if (!UUID.test(id)) throw notFound('Domain');
    const b = objectBody(body, ['open_tracking', 'click_tracking']);
    const problems: FieldProblem[] = [];
    if (Object.keys(b).length === 0) problems.push({ field: '(body)', message: 'must change open_tracking or click_tracking' });
    for (const f of ['open_tracking', 'click_tracking'] as const) if (b[f] !== undefined && typeof b[f] !== 'boolean') problems.push({ field: f, message: 'must be true or false' });
    if (problems.length > 0) throw validationFailed(problems);
    return this.db.tenant(auth.organizationId, async (c) => {
      const d = (
        await c.query<DomainRow>(
          `UPDATE domains SET open_tracking = coalesce($2, open_tracking), click_tracking = coalesce($3, click_tracking) WHERE id = $1 AND deleted_at IS NULL RETURNING ${DOMAIN_COLUMNS}`,
          [id, b.open_tracking ?? null, b.click_tracking ?? null],
        )
      ).rows[0];
      if (!d) throw notFound('Domain');
      await securityEvent(c, auth.organizationId, 'domain.updated', 'info', { domain_id: id, changed: b });
      return presentDomain(d, await loadRecords(c, d.organization_id, d.id));
    });
  }

  /**
   * Deletes a domain: it disappears from the API, sends from it stop (the send API refuses it; the delivery worker
   * fails its mail not yet handed over), the scheduler stops checking it, and its DKIM key is removed from the store.
   * The row stays, so the messages sent from it keep their history; the name can be added again.
   */
  async remove(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Domain');
    const d = await this.db.tenant(auth.organizationId, async (c) => {
      const r = (
        await c.query<{ domain_name: string; dkim_private_key_ref: string }>(
          'UPDATE domains SET deleted_at = now(), next_check_at = NULL WHERE id = $1 AND deleted_at IS NULL RETURNING domain_name, dkim_private_key_ref',
          [id],
        )
      ).rows[0];
      if (!r) throw notFound('Domain');
      await securityEvent(c, auth.organizationId, 'domain.deleted', 'warning', { domain_id: id, domain: r.domain_name });
      return r;
    });
    await this.forget(d.dkim_private_key_ref);
    return { object: 'domain' as const, id, deleted: true as const };
  }

  /** Checks the records now (each lookup bounded by the resolver's timeout) and returns the domain after the check. */
  async verify(auth: AuthContext, id: string) {
    if (!UUID.test(id)) throw notFound('Domain');
    const org = auth.organizationId;
    // DNS is asked outside the transaction; the result is written with the domain row locked.
    const records = await this.db.tenant(org, async (c) => {
      await this.one(c, id);
      return loadRecords(c, org, id);
    });
    const outcomes = await lookUp(this.config.resolver, records);
    return this.db.tenant(org, async (c) => {
      const r = await recordCheck(c, org, id, records, outcomes);
      if (!r) throw notFound('Domain');
      return presentDomain(r.domain, r.records);
    });
  }
}
