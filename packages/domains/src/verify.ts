// Verification of a domain's records: on request (contract verifyDomain) and by the scheduler (every 24 hours for a
// verified domain, hourly while a new one is being set up or DNS did not answer). DNS is asked outside any
// transaction; the result is then written with the domain row locked, so a request and the scheduler checking at
// once record two checks but announce a change once.
import type pg from 'pg';
import { checkRecord, type CheckOutcome, type DnsRecord, type DnsResolver, type RecordStatus } from './records.ts';

export type DomainStatus = 'pending' | 'verified' | 'failed' | 'temporary_failure';
export type CheckResult = 'verified' | 'failed' | 'dns_changed' | 'temporary_failure';
type Db = pg.Pool | pg.PoolClient;

export interface DomainRow {
  id: string;
  organization_id: string;
  domain_name: string;
  verification_status: DomainStatus;
  open_tracking: boolean;
  click_tracking: boolean;
  created_at: Date;
  verified_at: Date | null;
  last_checked_at: Date | null;
}

export const DOMAIN_COLUMNS = 'id, organization_id, domain_name, verification_status, open_tracking, click_tracking, created_at, verified_at, last_checked_at';
const ORDER = "CASE purpose WHEN 'dkim' THEN 1 WHEN 'spf' THEN 2 WHEN 'return_path' THEN 3 WHEN 'dmarc' THEN 4 ELSE 5 END, name";

/** The contract's Domain object. */
export function presentDomain(d: DomainRow, records: DnsRecord[]) {
  return {
    object: 'domain' as const,
    id: d.id,
    name: d.domain_name,
    status: d.verification_status,
    open_tracking: d.open_tracking,
    click_tracking: d.click_tracking,
    records,
    created_at: d.created_at,
    verified_at: d.verified_at,
    last_checked_at: d.last_checked_at,
  };
}

export async function loadRecords(db: Db, organizationId: string, domainId: string): Promise<DnsRecord[]> {
  const rows = (
    await db.query<{ purpose: DnsRecord['purpose']; record_type: DnsRecord['type']; name: string; value: string; priority: number | null; required: boolean; status: RecordStatus }>(
      `SELECT purpose, record_type, name, value, priority, required, status FROM flyttmail.dns_records WHERE domain_id = $1 AND organization_id = $2 ORDER BY ${ORDER}`,
      [domainId, organizationId],
    )
  ).rows;
  return rows.map((r) => ({ purpose: r.purpose, type: r.record_type, name: r.name, value: r.value, ...(r.priority === null ? {} : { priority: r.priority }), required: r.required, status: r.status }));
}

/** Asks DNS for every record at once; each lookup is bounded by the resolver's timeout. */
export async function lookUp(resolver: DnsResolver, records: DnsRecord[]): Promise<CheckOutcome[]> {
  return Promise.all(records.map((r) => checkRecord(resolver, r)));
}

/** The outcome of a check, from what DNS said about the required records and the status before. */
export function judge(records: DnsRecord[], outcomes: CheckOutcome[], previous: DomainStatus): { result: CheckResult; status: DomainStatus } {
  const required = outcomes.filter((_, i) => records[i]!.required);
  if (required.every((o) => o === 'found')) return { result: 'verified', status: 'verified' };
  if (required.includes('missing')) return previous === 'verified' ? { result: 'dns_changed', status: 'failed' } : { result: 'failed', status: 'failed' };
  // DNS did not answer for some record: no conclusion. A verified domain keeps sending; the check is repeated soon.
  return { result: 'temporary_failure', status: previous === 'verified' ? 'verified' : 'temporary_failure' };
}

/**
 * Writes a check: record statuses, the domain's status and next check, a domain_verifications row (which announces a
 * change of standing to webhooks, migration 0007) and, when a verified domain lost its records, the security event
 * domain.dns_changed (plan §5.3). Must run in a transaction. Undefined if the domain is gone or deleted.
 */
export async function recordCheck(c: pg.PoolClient, organizationId: string, domainId: string, records: DnsRecord[], outcomes: CheckOutcome[]) {
  const d = (
    await c.query<DomainRow>(`SELECT ${DOMAIN_COLUMNS} FROM flyttmail.domains WHERE id = $1 AND organization_id = $2 AND deleted_at IS NULL FOR UPDATE`, [domainId, organizationId])
  ).rows[0];
  if (!d) return undefined;
  const { result, status } = judge(records, outcomes, d.verification_status);
  const checked = records.map((r, i) => ({ ...r, status: outcomes[i] === 'found' ? 'verified' : outcomes[i] === 'missing' ? (r.required ? 'failed' : 'pending') : r.status }) as DnsRecord);
  for (const r of checked)
    await c.query('UPDATE flyttmail.dns_records SET status = $4, last_checked_at = now() WHERE domain_id = $1 AND organization_id = $2 AND purpose = $3 AND name = $5', [domainId, organizationId, r.purpose, r.status, r.name]);
  // Next check: a verified domain daily; hourly while DNS did not answer, or for three days after the domain was added
  // (records are being published); daily after that.
  const updated = (
    await c.query<DomainRow>(
      `UPDATE flyttmail.domains SET verification_status = $3, last_checked_at = now(),
         verified_at = CASE WHEN $3 = 'verified' THEN coalesce(verified_at, now()) ELSE NULL END,
         next_check_at = now() + CASE
           WHEN $4 = 'temporary_failure' THEN interval '1 hour'
           WHEN $3 = 'verified' THEN interval '24 hours'
           WHEN created_at > now() - interval '72 hours' THEN interval '1 hour'
           ELSE interval '24 hours' END
       WHERE id = $1 AND organization_id = $2 RETURNING ${DOMAIN_COLUMNS}`,
      [domainId, organizationId, status, result],
    )
  ).rows[0]!;
  const details = { status, records: checked.map((r, i) => ({ purpose: r.purpose, type: r.type, name: r.name, status: r.status, outcome: outcomes[i] })) };
  // clock_timestamp(), not the transaction's start: a check that waited for the row lock is recorded after the one it
  // waited for, so the history reads in the order the checks were decided.
  await c.query('INSERT INTO flyttmail.domain_verifications (organization_id, domain_id, result, previous_status, details, checked_at) VALUES ($1, $2, $3, $4, $5, clock_timestamp())', [
    organizationId,
    domainId,
    result,
    d.verification_status,
    details,
  ]);
  if (result === 'dns_changed')
    await c.query("INSERT INTO flyttmail.security_events (organization_id, type, severity, details) VALUES ($1, 'domain.dns_changed', 'warning', $2)", [
      organizationId,
      { domain_id: domainId, domain: d.domain_name, records: details.records.filter((r) => r.status !== 'verified') },
    ]);
  return { domain: updated, records: checked, result, previous: d.verification_status };
}

/** One check of one domain, as flyttmail_service (the scheduler): DNS first, then the result in a transaction. */
export async function verifyDomain(pool: pg.Pool, organizationId: string, domainId: string, resolver: DnsResolver) {
  const records = await loadRecords(pool, organizationId, domainId);
  const outcomes = await lookUp(resolver, records);
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const r = await recordCheck(c, organizationId, domainId, records, outcomes);
    await c.query('COMMIT');
    return r;
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

/**
 * The scheduled re-check (flyttmail_service): claims due domains with SKIP LOCKED, moving their next check ahead first
 * (a lease, so a stopped scheduler's claims come due again), and checks them. Returns how many were checked.
 */
export async function checkDueDomains(pool: pg.Pool, resolver: DnsResolver, o: { batch?: number; leaseSeconds?: number; log?: (l: string) => void } = {}): Promise<number> {
  const due = (
    await pool.query<{ id: string; organization_id: string }>(
      `UPDATE flyttmail.domains d SET next_check_at = now() + make_interval(secs => $2)
       FROM (SELECT id FROM flyttmail.domains WHERE deleted_at IS NULL AND next_check_at <= now() ORDER BY next_check_at LIMIT $1 FOR UPDATE SKIP LOCKED) due
       WHERE d.id = due.id RETURNING d.id, d.organization_id`,
      [o.batch ?? 20, o.leaseSeconds ?? 300],
    )
  ).rows;
  let n = 0;
  for (const d of due) {
    try {
      if (await verifyDomain(pool, d.organization_id, d.id, resolver)) n++;
    } catch (err) {
      (o.log ?? console.warn)(`domain check ${d.id} failed: ${(err as Error).message}`);
    }
  }
  return n;
}
