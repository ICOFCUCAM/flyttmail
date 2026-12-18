// Sending domains: DKIM key generation, required DNS records and verification.
import { generateKeyPairSync } from 'node:crypto';
import { promises as dnsPromises } from 'node:dns';
import type { DB } from '../db.ts';
import type { Config } from '../config.ts';
import { ApiError, isValidDomain, newId, now, parseJson } from '../lib/util.ts';
import { PLANS } from '../config.ts';

export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
}

export const systemResolver: DnsResolver = {
  resolveTxt: (n) => dnsPromises.resolveTxt(n),
  resolveMx: (n) => dnsPromises.resolveMx(n),
};

export interface DnsRecord {
  purpose: 'dkim' | 'spf' | 'dmarc' | 'return_path';
  type: 'TXT' | 'MX';
  name: string;
  value: string;
  priority?: number;
  required: boolean;
  status: 'pending' | 'verified' | 'failed';
}

export interface DomainRow {
  id: string;
  account_id: string;
  name: string;
  status: 'pending' | 'verified' | 'failed';
  dkim_selector: string;
  dkim_private_key: string;
  dkim_public_key: string;
  open_tracking: number;
  click_tracking: number;
  records_json: string;
  created_at: string;
  verified_at: string | null;
  last_checked_at: string | null;
}

export function publicDomain(d: DomainRow) {
  return {
    id: d.id,
    name: d.name,
    status: d.status,
    open_tracking: Boolean(d.open_tracking),
    click_tracking: Boolean(d.click_tracking),
    records: parseJson<DnsRecord[]>(d.records_json, []),
    created_at: d.created_at,
    verified_at: d.verified_at,
    last_checked_at: d.last_checked_at,
  };
}

function dkimTxtValue(publicKeyPem: string): string {
  const b64 = publicKeyPem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  return `v=DKIM1; k=rsa; p=${b64}`;
}

function buildRecords(config: Config, name: string, selector: string, publicKeyPem: string): DnsRecord[] {
  return [
    { purpose: 'dkim', type: 'TXT', name: `${selector}._domainkey.${name}`, value: dkimTxtValue(publicKeyPem), required: true, status: 'pending' },
    { purpose: 'spf', type: 'TXT', name, value: `v=spf1 ${config.spfInclude} ~all`, required: true, status: 'pending' },
    { purpose: 'return_path', type: 'MX', name: `bounces.${name}`, value: config.bounceMxHost, priority: 10, required: false, status: 'pending' },
    { purpose: 'dmarc', type: 'TXT', name: `_dmarc.${name}`, value: 'v=DMARC1; p=none;', required: false, status: 'pending' },
  ];
}

export function createDomain(db: DB, config: Config, accountId: string, plan: string, rawName: string): DomainRow {
  const name = rawName.trim().toLowerCase().replace(/\.$/, '');
  if (!isValidDomain(name)) throw new ApiError(422, 'validation_error', `Invalid domain name: ${rawName}`);
  const limit = PLANS[plan]?.maxDomains ?? 1;
  const count = (db.prepare('SELECT COUNT(*) AS n FROM domains WHERE account_id = ?').get(accountId) as { n: number }).n;
  if (count >= limit) throw new ApiError(403, 'plan_limit', `Your plan allows ${limit} domain(s)`);

  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const selector = `fm${new Date().toISOString().slice(0, 7).replace('-', '')}`;
  const id = newId('dom');
  const records = buildRecords(config, name, selector, publicKey);
  try {
    db.prepare(
      'INSERT INTO domains (id, account_id, name, dkim_selector, dkim_private_key, dkim_public_key, records_json, created_at) VALUES (?,?,?,?,?,?,?,?)',
    ).run(id, accountId, name, selector, privateKey, publicKey, JSON.stringify(records), now());
  } catch (err) {
    if (String(err).includes('UNIQUE')) throw new ApiError(409, 'conflict', `Domain ${name} already exists`);
    throw err;
  }
  return getDomain(db, accountId, id);
}

export function getDomain(db: DB, accountId: string, id: string): DomainRow {
  const row = db.prepare('SELECT * FROM domains WHERE account_id = ? AND id = ?').get(accountId, id) as DomainRow | undefined;
  if (!row) throw new ApiError(404, 'not_found', `Domain ${id} not found`);
  return row;
}

async function check(resolver: DnsResolver, rec: DnsRecord): Promise<boolean> {
  try {
    if (rec.type === 'MX') {
      const mx = await resolver.resolveMx(rec.name);
      return mx.some((m) => m.exchange.toLowerCase().replace(/\.$/, '') === rec.value.toLowerCase());
    }
    const txt = (await resolver.resolveTxt(rec.name)).map((chunks) => chunks.join(''));
    const norm = (s: string) => s.replace(/\s+/g, '').toLowerCase();
    if (rec.purpose === 'spf') {
      const include = rec.value.split(' ')[1].toLowerCase();
      return txt.some((t) => t.toLowerCase().startsWith('v=spf1') && t.toLowerCase().split(/\s+/).includes(include));
    }
    if (rec.purpose === 'dmarc') return txt.some((t) => t.toLowerCase().startsWith('v=dmarc1'));
    return txt.some((t) => norm(t) === norm(rec.value));
  } catch {
    return false;
  }
}

/** Look up every record; the domain is verified once all required records match. */
export async function verifyDomain(db: DB, resolver: DnsResolver, accountId: string, id: string): Promise<DomainRow> {
  const domain = getDomain(db, accountId, id);
  const records = parseJson<DnsRecord[]>(domain.records_json, []);
  for (const rec of records) rec.status = (await check(resolver, rec)) ? 'verified' : rec.required ? 'failed' : 'pending';
  const ok = records.filter((r) => r.required).every((r) => r.status === 'verified');
  const ts = now();
  db.prepare('UPDATE domains SET records_json = ?, status = ?, last_checked_at = ?, verified_at = CASE WHEN ? THEN COALESCE(verified_at, ?) ELSE NULL END WHERE id = ?')
    .run(JSON.stringify(records), ok ? 'verified' : 'failed', ts, ok ? 1 : 0, ts, domain.id);
  return getDomain(db, accountId, id);
}

export function findSendingDomain(db: DB, accountId: string, name: string): DomainRow | undefined {
  return db.prepare('SELECT * FROM domains WHERE account_id = ? AND name = ?').get(accountId, name) as DomainRow | undefined;
}
