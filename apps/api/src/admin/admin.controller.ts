import { timingSafeEqual } from 'node:crypto';
import { Body, Controller, Get, HttpCode, Inject, Injectable, Param, Patch, Post, UseGuards, type CanActivate, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';
import { ApiKeysService } from '../api-keys/api-keys.service.ts';
import { Public, sha256 } from '../auth/auth.ts';
import { ApiError, notFound, validationFailed, type FieldProblem } from '../common/errors.ts';
import { securityEvent } from '../common/security-events.ts';
import { objectBody, UUID } from '../common/validate.ts';
import type { ApiConfig } from '../config.ts';
import { CONFIG, Database } from '../database.ts';

/** Operator API: ADMIN_TOKEN as a Bearer token. Not part of the public contract (separate admin contract, WP 1.6). */
@Injectable()
export class AdminGuard implements CanActivate {
  constructor(@Inject(CONFIG) private readonly config: ApiConfig) {}

  canActivate(ctx: ExecutionContext): boolean {
    const header = ctx.switchToHttp().getRequest<FastifyRequest>().headers.authorization ?? '';
    const given = header.startsWith('Bearer ') ? header.slice(7) : '';
    const expected = this.config.adminToken;
    // Compare digests, so the comparison takes the same time whatever the lengths.
    if (!expected || !given || !timingSafeEqual(Buffer.from(sha256(given)), Buffer.from(sha256(expected)))) {
      throw new ApiError(401, 'unauthenticated', 'Admin token required');
    }
    return true;
  }
}

const STATUSES = ['active', 'suspended', 'closed'] as const;

interface OrgRow {
  id: string;
  name: string;
  plan_id: string;
  status: string;
  suspended_reason: string | null;
  created_at: Date;
}

const presentOrg = (o: OrgRow) => ({ object: 'organization' as const, id: o.id, name: o.name, plan: o.plan_id, status: o.status, suspended_reason: o.suspended_reason, created_at: o.created_at });

/**
 * Provisioning runs as flyttmail_service: the app role may not create organizations (schema: REVOKE INSERT ON
 * organizations), so a tenant can never create another tenant.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/organizations')
export class AdminController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(ApiKeysService) private readonly keys: ApiKeysService,
  ) {}

  /** A new organization and its first full-access key (the token is shown only here). */
  @Post()
  @HttpCode(201)
  async create(@Body() body: unknown) {
    const b = objectBody(body, ['name', 'plan']);
    const problems: FieldProblem[] = [];
    if (typeof b.name !== 'string' || b.name.trim().length === 0 || b.name.length > 200) problems.push({ field: 'name', message: 'must be 1 to 200 characters' });
    if (b.plan !== undefined && typeof b.plan !== 'string') problems.push({ field: 'plan', message: 'must be a plan id' });
    if (problems.length > 0) throw validationFailed(problems);
    return this.db.service(async (c) => {
      const plan = (b.plan as string | undefined) ?? 'free';
      const known = await c.query('SELECT 1 FROM flyttmail.plans WHERE id = $1 AND active', [plan]);
      if (known.rowCount === 0) throw validationFailed([{ field: 'plan', message: 'no such plan' }]);
      const org = (await c.query<OrgRow>('INSERT INTO flyttmail.organizations (name, plan_id) VALUES ($1, $2) RETURNING *', [(b.name as string).trim(), plan])).rows[0];
      const api_key = await this.keys.insert(c, org.id, { name: 'Default key', permission: 'full', domainId: null, expiresAt: null });
      return { organization: presentOrg(org), api_key };
    });
  }

  @Get()
  async list() {
    const rows = await this.db.service((c) => c.query<OrgRow>('SELECT * FROM flyttmail.organizations ORDER BY created_at DESC LIMIT 500'));
    return { object: 'list', has_more: rows.rowCount === 500, data: rows.rows.map(presentOrg) };
  }

  /** Plan and status changes. Suspension and closure are security events (plan §5.5). */
  @Patch(':id')
  async update(@Param('id') id: string, @Body() body: unknown) {
    if (!UUID.test(id)) throw notFound('Organization');
    const b = objectBody(body, ['plan', 'status', 'reason']);
    const problems: FieldProblem[] = [];
    if (b.status !== undefined && !STATUSES.includes(b.status as (typeof STATUSES)[number])) problems.push({ field: 'status', message: 'must be active, suspended or closed' });
    if (b.plan !== undefined && typeof b.plan !== 'string') problems.push({ field: 'plan', message: 'must be a plan id' });
    if (b.reason !== undefined && (typeof b.reason !== 'string' || b.reason.length > 500)) problems.push({ field: 'reason', message: 'must be text up to 500 characters' });
    if (problems.length > 0) throw validationFailed(problems);
    return this.db.service(async (c) => {
      const before = (await c.query<OrgRow>('SELECT * FROM flyttmail.organizations WHERE id = $1 FOR UPDATE', [id])).rows[0];
      if (!before) throw notFound('Organization');
      if (b.plan !== undefined && (await c.query('SELECT 1 FROM flyttmail.plans WHERE id = $1 AND active', [b.plan])).rowCount === 0) {
        throw validationFailed([{ field: 'plan', message: 'no such plan' }]);
      }
      // A plan without dedicated IPs while the organization still owns a pool: release the pool first.
      if (b.plan !== undefined && b.plan !== before.plan_id) {
        const keeps = (await c.query("SELECT coalesce((features->>'dedicated_ip')::boolean, false) AS d FROM flyttmail.plans WHERE id = $1", [b.plan])).rows[0].d;
        const owns = (await c.query('SELECT 1 FROM flyttmail.dedicated_ip_pools WHERE organization_id = $1', [id])).rowCount;
        if (!keeps && owns) {
          const message = `Plan ${b.plan} has no dedicated IPs: release this organization's IP pools first (DELETE /admin/ip-pools/:pool)`;
          throw new ApiError(409, 'invalid_state', message, [{ reason_code: 'dedicated_ip_assigned', message }]);
        }
      }
      const status = (b.status as string | undefined) ?? before.status;
      const reason = status === 'active' ? null : ((b.reason as string | undefined) ?? before.suspended_reason ?? 'manual');
      const after = (
        await c.query<OrgRow>('UPDATE flyttmail.organizations SET plan_id = $2, status = $3, suspended_reason = $4 WHERE id = $1 RETURNING *', [
          id,
          (b.plan as string | undefined) ?? before.plan_id,
          status,
          reason,
        ])
      ).rows[0];
      if (status !== before.status) {
        const type = status === 'active' ? 'organization.reinstated' : status === 'suspended' ? 'organization.suspended' : 'organization.closed';
        await securityEvent(c, id, type, status === 'active' ? 'info' : 'critical', { reason: reason ?? 'manual', by: 'admin', from: before.status });
      }
      return presentOrg(after);
    });
  }
}
