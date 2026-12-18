import { Inject, Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import pg from 'pg';
import { withTenant } from '@flyttmail/database';
import type { ApiConfig } from './config.ts';

export const CONFIG = Symbol('CONFIG');
export const POOLS = Symbol('POOLS');

export interface Pools {
  /** flyttmail_app: subject to row-level security. */
  app: pg.Pool;
  /** flyttmail_service: BYPASSRLS, for operator provisioning only. */
  service: pg.Pool;
  /** Whether the app created the pools (and so closes them on shutdown). */
  owned: boolean;
}

export function createPools(config: ApiConfig): Pools {
  // The schema on the search path, and an optional role switch (a login role that is a member of the real one).
  const options = (role?: string) => ['-c search_path=flyttmail,pg_temp', ...(role ? [`-c role=${role}`] : [])].join(' ');
  const app = new pg.Pool({ connectionString: config.databaseUrl, options: options(config.databaseAppRole), max: 10 });
  const service = new pg.Pool({ connectionString: config.serviceDatabaseUrl, options: options(config.databaseServiceRole), max: 2 });
  // An idle connection can fail (database restart, failover, network). Without a listener, pg turns that into an
  // uncaught error that ends the process; with one, the pool drops the connection and opens a new one when needed.
  const logger = new Logger('Database');
  for (const [name, pool] of [['app', app], ['service', service]] as const) {
    pool.on('error', (err) => logger.warn(`idle ${name} connection lost: ${err.message}`));
  }
  return { app, service, owned: true };
}

/** Database access. Request code uses `tenant()`; nothing else in a request path touches the service role. */
@Injectable()
export class Database implements OnModuleDestroy {
  constructor(@Inject(POOLS) private readonly pools: Pools) {}

  /** A transaction scoped to one organization: RLS limits every query to its rows (architecture spec §5). */
  tenant<T>(organizationId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    return withTenant(this.pools.app, organizationId, fn);
  }

  /** The app role without a tenant: only for the pre-tenant lookup functions (authenticate_api_key). */
  get app(): pg.Pool {
    return this.pools.app;
  }

  /** The service role's pool, for operator code that opens its own transactions (the warm-up status). */
  get servicePool(): pg.Pool {
    return this.pools.service;
  }

  /** A transaction as the service role. Operator provisioning only (admin module). */
  async service<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pools.service.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  async onModuleDestroy(): Promise<void> {
    if (this.pools.owned) await Promise.all([this.pools.app.end(), this.pools.service.end()]);
  }
}
