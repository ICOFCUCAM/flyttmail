// The DNS records a sending domain publishes, and the check of each against DNS. Ported from the prototype's
// services/domains.ts, with the records the new stack's delivery needs: the VERP return path is
// bounce+<id>@<return_path_subdomain>.<domain>, so SPF and the bounce MX are on that subdomain (relaxed SPF alignment
// with the From domain for DMARC), and DKIM signs as the domain itself.
import { generateKeyPairSync, randomBytes } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { domainToASCII } from 'node:url';

export type RecordPurpose = 'dkim' | 'spf' | 'return_path' | 'dmarc';
export type RecordStatus = 'pending' | 'verified' | 'failed';

export interface DnsRecord {
  purpose: RecordPurpose;
  type: 'TXT' | 'MX';
  name: string;
  value: string;
  priority?: number;
  required: boolean;
  status: RecordStatus;
}

export interface DnsSettings {
  /** The SPF mechanism customers include, e.g. `include:_spf.mail.flyttmail.com` (SPF_INCLUDE, register N-02). */
  spfInclude: string;
  /** Where the return-path subdomain's MX points: the MTA that takes bounces (BOUNCE_MX_HOST). */
  bounceMxHost: string;
}

export interface DnsResolver {
  resolveTxt(name: string): Promise<string[][]>;
  resolveMx(name: string): Promise<{ exchange: string; priority: number }[]>;
}

/** The system resolver with a bound on each lookup (3 s, 2 tries), so a check never hangs a request. */
export function systemResolver(timeoutMs = 3000): DnsResolver {
  const r = new Resolver({ timeout: timeoutMs, tries: 2 });
  return { resolveTxt: (n) => r.resolveTxt(n), resolveMx: (n) => r.resolveMx(n) };
}

/** Names that can never be a customer's sending domain. */
const RESERVED = /(^|\.)(localhost|local|internal|invalid|test|onion|home\.arpa|in-addr\.arpa|ip6\.arpa)$/;

/**
 * A domain name as stored: lower case, no trailing dot, IDNs in their ASCII (punycode) form, letters-digits-hyphens
 * labels of at most 63 characters, at least two labels, a top-level label that is not all digits. Undefined if it
 * is not a usable domain name.
 */
export function normalizeDomain(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().replace(/\.$/, '');
  if (trimmed.length === 0 || trimmed.length > 253 || /[\s/@:]/.test(trimmed)) return undefined;
  const ascii = domainToASCII(trimmed);
  if (!ascii || ascii.length > 253) return undefined;
  const labels = ascii.split('.');
  if (labels.length < 2) return undefined;
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return undefined;
  if (/^\d+$/.test(labels.at(-1)!)) return undefined;
  if (RESERVED.test(ascii)) return undefined;
  return ascii;
}

export const RETURN_PATH_SUBDOMAIN = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;

/** A new 2048-bit RSA DKIM key and its selector: `fm<yyyymm><4 hex>`, so a later rotation gets a new name. */
export function newDkimKey(now = new Date()): { selector: string; publicKeyPem: string; privateKeyPem: string } {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { selector: `fm${now.toISOString().slice(0, 7).replace('-', '')}${randomBytes(2).toString('hex')}`, publicKeyPem: publicKey, privateKeyPem: privateKey };
}

/** The base64 key of a PEM public key, as DKIM's p= tag carries it. */
export const dkimPublicKey = (pem: string) => pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');

/** The records to publish, in the order they are shown. */
export function buildRecords(s: DnsSettings, domain: string, selector: string, publicKey: string, returnPath: string): DnsRecord[] {
  const rp = `${returnPath}.${domain}`;
  return [
    { purpose: 'dkim', type: 'TXT', name: `${selector}._domainkey.${domain}`, value: `v=DKIM1; k=rsa; p=${dkimPublicKey(publicKey)}`, required: true, status: 'pending' },
    { purpose: 'spf', type: 'TXT', name: rp, value: `v=spf1 ${s.spfInclude} ~all`, required: true, status: 'pending' },
    { purpose: 'return_path', type: 'MX', name: rp, value: s.bounceMxHost, priority: 10, required: true, status: 'pending' },
    { purpose: 'dmarc', type: 'TXT', name: `_dmarc.${domain}`, value: 'v=DMARC1; p=none;', required: false, status: 'pending' },
  ];
}

/** found: the record matches; missing: DNS answered and it does not (or there is none); unknown: DNS did not answer. */
export type CheckOutcome = 'found' | 'missing' | 'unknown';

/** Answers that mean "there is no such record", as opposed to a resolver that could not answer. */
const ABSENT = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN', 'ENONAME']);

/** DKIM tags (`v=DKIM1; k=rsa; p=…`) as a map, values with their white space removed. */
function tags(record: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const part of record.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) m.set(part.slice(0, i).trim().toLowerCase(), part.slice(i + 1).replace(/\s+/g, ''));
  }
  return m;
}

export async function checkRecord(resolver: DnsResolver, rec: DnsRecord): Promise<CheckOutcome> {
  try {
    if (rec.type === 'MX') {
      const mx = await resolver.resolveMx(rec.name);
      return mx.some((m) => m.exchange.toLowerCase().replace(/\.$/, '') === rec.value.toLowerCase()) ? 'found' : 'missing';
    }
    const txt = (await resolver.resolveTxt(rec.name)).map((chunks) => chunks.join(''));
    switch (rec.purpose) {
      case 'spf': {
        // Exactly one SPF record (two is a permanent error for receivers), and it includes FlyttMail's.
        const spf = txt.filter((t) => /^v=spf1(\s|$)/i.test(t.trim()));
        const include = rec.value.split(/\s+/)[1]!.toLowerCase();
        return spf.length === 1 && spf[0]!.toLowerCase().split(/\s+/).includes(include) ? 'found' : 'missing';
      }
      case 'dmarc':
        return txt.filter((t) => /^v=DMARC1\s*(;|$)/i.test(t.trim())).length === 1 ? 'found' : 'missing';
      case 'dkim': {
        // The published key must be this one; tag order, spacing and extra tags (t=, s=) do not matter.
        const want = tags(rec.value).get('p');
        const keys = txt.map(tags).filter((t) => (t.get('v') ?? 'DKIM1').toUpperCase() === 'DKIM1' && (t.get('k') ?? 'rsa').toLowerCase() === 'rsa');
        return keys.length === 1 && keys[0]!.get('p') === want ? 'found' : 'missing';
      }
      default:
        return 'missing';
    }
  } catch (err) {
    return ABSENT.has((err as NodeJS.ErrnoException).code ?? '') ? 'missing' : 'unknown';
  }
}
