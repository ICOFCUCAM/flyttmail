import type pg from 'pg';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Runs `fn` in a transaction scoped to one tenant. The tenant is set with set_config(..., is_local = true), the
 * equivalent of SET LOCAL, so it ends with the transaction and can never leak to the next user of a pooled
 * connection. Row-level security then limits every query in `fn` to that organization's rows.
 *
 * `organizationId` must come from authentication (the API key or the console session), never from the request
 * body, path or a frontend value (plan §3.8.2).
 */
export async function withTenant<T>(pool: pg.Pool, organizationId: string, fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  if (!UUID.test(organizationId)) throw new Error('withTenant: organizationId must be a UUID');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('flyttmail.organization_id', $1, true)", [organizationId]);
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
