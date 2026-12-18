import type pg from 'pg';

/** Append-only security events (plan §5.6; forwarded to OPALAVA by a worker). Inside the caller's transaction. */
export async function securityEvent(
  client: pg.PoolClient,
  organizationId: string,
  type: string,
  severity: 'info' | 'warning' | 'critical',
  details: Record<string, unknown>,
): Promise<void> {
  await client.query('INSERT INTO flyttmail.security_events (organization_id, type, severity, details) VALUES ($1, $2, $3, $4)', [
    organizationId,
    type,
    severity,
    JSON.stringify(details),
  ]);
}
