import { Body, Controller, Delete, Get, Inject, Param, Put, UseGuards } from '@nestjs/common';
import { dedicatedPools, warmupStatus, type WarmupSettings } from '@flyttmail/warmup';
import { Public } from '../auth/auth.ts';
import { ApiError, notFound, validationFailed } from '../common/errors.ts';
import { securityEvent } from '../common/security-events.ts';
import { objectBody, UUID } from '../common/validate.ts';
import type { ApiConfig } from '../config.ts';
import { CONFIG, Database } from '../database.ts';
import { AdminGuard } from './admin.controller.ts';

// Operator routes for the IP warm-up and dedicated IPs (ported from prototype/src/routes/admin.ts). The limits are
// enforced by the delivery worker (packages/warmup); these routes read them and assign pools.

/** The contract's error codes, with the specific rule in details[].reason_code. */
const refused = (status: number, code: 'invalid_state' | 'forbidden', reason_code: string, message: string) => new ApiError(status, code, message, [{ reason_code, message }]);

const off: WarmupSettings = {
  transports: [],
  schedule: [200],
  growth: 1.5,
  targetDaily: 200,
  broadcastShare: 0.5,
  maxBounceRate: 0.02,
  maxComplaintRate: 0.001,
  severeFactor: 2.5,
  minSample: 50,
  minUsedShare: 0.5,
  groups: [],
  groupShare: 0.5,
  ipPools: [],
};

/** Today's limits and use per IP pool and mailbox provider, and the last 30 days with the reason for each limit. */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/warmup')
export class WarmupController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: ApiConfig,
  ) {}

  @Get()
  status() {
    return warmupStatus(this.db.servicePool, this.config.warmup ?? off);
  }
}

/** Dedicated IPs: which IP pools (WARMUP_IP_POOLS) belong to one organization (plan feature dedicated_ip). */
@Public()
@UseGuards(AdminGuard)
@Controller('admin/ip-pools')
export class IpPoolsController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(CONFIG) private readonly config: ApiConfig,
  ) {}

  private get pools(): string[] {
    return this.config.warmup?.ipPools ?? [];
  }

  @Get()
  list() {
    return this.db.service(async (c) => {
      const owners = await dedicatedPools(c);
      const names = new Map(
        (await c.query<{ id: string; name: string }>('SELECT id, name FROM flyttmail.organizations WHERE id = ANY($1)', [[...owners.values()]])).rows.map((o) => [o.id, o.name]),
      );
      return {
        object: 'list',
        enabled: this.pools.length > 0,
        data: this.pools.map((pool) => {
          const owner = owners.get(pool) ?? null;
          return { pool, dedicated_to: owner, organization_name: owner ? (names.get(owner) ?? null) : null };
        }),
        unconfigured: [...owners].filter(([p]) => !this.pools.includes(p)).map(([pool, organization_id]) => ({ pool, organization_id })),
      };
    });
  }

  /** Dedicates a pool to an organization whose plan has dedicated_ip. Idempotent for the same organization. */
  @Put(':pool')
  assign(@Param('pool') pool: string, @Body() body: unknown) {
    const b = objectBody(body, ['organization_id']);
    const pools = this.pools;
    if (pools.length === 0) throw refused(409, 'invalid_state', 'ip_pools_off', 'Dedicated IPs need several IP pools (WARMUP_IP_POOLS)');
    if (!pools.includes(pool)) throw new ApiError(404, 'not_found', `IP pool ${pool} is not in WARMUP_IP_POOLS (${pools.join(', ')})`);
    if (typeof b.organization_id !== 'string' || !UUID.test(b.organization_id)) throw validationFailed([{ field: 'organization_id', message: 'must be an organization id' }]);
    const orgId = b.organization_id;
    return this.db.service(async (c) => {
      // One assignment at a time: the "last shared pool" rule must see every other assignment.
      await c.query('LOCK TABLE flyttmail.dedicated_ip_pools IN SHARE ROW EXCLUSIVE MODE');
      const org = (await c.query<{ plan_id: string; dedicated: boolean }>(
        "SELECT o.plan_id, coalesce((p.features->>'dedicated_ip')::boolean, false) AS dedicated FROM flyttmail.organizations o JOIN flyttmail.plans p ON p.id = o.plan_id WHERE o.id = $1",
        [orgId],
      )).rows[0];
      if (!org) throw notFound('Organization');
      if (!org.dedicated) throw refused(403, 'forbidden', 'plan_feature', `Plan ${org.plan_id} has no dedicated IPs (needs a plan with dedicated_ip)`);
      const owners = await dedicatedPools(c);
      const owner = owners.get(pool);
      if (owner && owner !== orgId) throw refused(409, 'invalid_state', 'pool_taken', `IP pool ${pool} is dedicated to another organization`);
      if (!owner && pools.filter((p) => !owners.has(p) && p !== pool).length === 0) {
        throw refused(409, 'invalid_state', 'last_shared_pool', `IP pool ${pool} is the last shared one: every other organization's mail would have no IP`);
      }
      if (!owner) {
        await c.query('INSERT INTO flyttmail.dedicated_ip_pools (pool, organization_id) VALUES ($1, $2)', [pool, orgId]);
        await securityEvent(c, orgId, 'organization.dedicated_ip_assigned', 'info', { pool, by: 'admin' });
      }
      return { pool, dedicated_to: orgId };
    });
  }

  /** Gives a dedicated pool back to the shared ones. */
  @Delete(':pool')
  release(@Param('pool') pool: string) {
    return this.db.service(async (c) => {
      const r = (await c.query<{ organization_id: string }>('DELETE FROM flyttmail.dedicated_ip_pools WHERE pool = $1 RETURNING organization_id', [pool])).rows[0];
      if (!r) throw new ApiError(404, 'not_found', `IP pool ${pool} is not dedicated to any organization`);
      await securityEvent(c, r.organization_id, 'organization.dedicated_ip_released', 'info', { pool, by: 'admin' });
      return { pool, dedicated_to: null };
    });
  }
}
