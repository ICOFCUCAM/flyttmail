// Which mailbox provider receives mail for a recipient domain: Gmail, Microsoft, Yahoo or other.
// Each of the big three judges a new sending IP on its own, so the warm-up limits them separately
// (services/warmup.ts). Consumer domains are known by name; business domains hosted on Google
// Workspace or Microsoft 365 (and Yahoo-hosted ones) are recognised from their MX records, which
// are looked up once and cached in mailbox_providers for 7 days.
import type { DB } from '../db.ts';
import type { DnsResolver } from './domains.ts';
import { now } from '../lib/util.ts';

export const MAILBOX_GROUPS = ['gmail', 'microsoft', 'yahoo', 'other'] as const;
export type MailboxGroup = (typeof MAILBOX_GROUPS)[number];

const CACHE_DAYS = 7;

/** By domain name alone; undefined when only the MX records can tell. */
export function groupByName(domain: string): MailboxGroup | undefined {
  const d = domain.toLowerCase();
  if (d === 'gmail.com' || d === 'googlemail.com') return 'gmail';
  if (/^(hotmail|outlook|live|msn|windowslive|passport)\.[a-z]{2,3}(\.[a-z]{2})?$/.test(d)) return 'microsoft';
  if (/^(yahoo|ymail|rocketmail)\.[a-z]{2,3}(\.[a-z]{2})?$/.test(d) || d === 'aol.com' || d === 'aim.com') return 'yahoo';
  return undefined;
}

/** By the host names of the domain's MX records. */
export function groupByMx(hosts: string[]): MailboxGroup {
  const h = hosts.map((x) => x.toLowerCase().replace(/\.$/, ''));
  if (h.some((x) => x === 'smtp.google.com' || x.endsWith('.google.com') || x.endsWith('.googlemail.com'))) return 'gmail';
  if (h.some((x) => x.endsWith('.protection.outlook.com') || x.endsWith('.outlook.com') || x.endsWith('.hotmail.com'))) return 'microsoft';
  if (h.some((x) => x.endsWith('.yahoodns.net') || x.endsWith('.aol.com'))) return 'yahoo';
  return 'other';
}

/** Synchronous lookup for reports and statistics: name rules, then the MX cache, else "other". */
export function cachedGroup(db: DB, domain: string): MailboxGroup {
  const d = domain.toLowerCase();
  const byName = groupByName(d);
  if (byName) return byName;
  const row = db.prepare('SELECT grp FROM mailbox_providers WHERE domain = ?').get(d) as { grp: MailboxGroup } | undefined;
  return row?.grp ?? 'other';
}

/** Classify domains, looking up MX records for unknown ones (failures count as "other", not cached). */
export async function classifyDomains(db: DB, domains: string[], resolver?: DnsResolver): Promise<Map<string, MailboxGroup>> {
  const out = new Map<string, MailboxGroup>();
  const fresh = new Date(Date.now() - CACHE_DAYS * 86_400_000).toISOString();
  for (const raw of new Set(domains.map((d) => d.toLowerCase()))) {
    const byName = groupByName(raw);
    if (byName) {
      out.set(raw, byName);
      continue;
    }
    const row = db.prepare('SELECT grp, checked_at FROM mailbox_providers WHERE domain = ?').get(raw) as { grp: MailboxGroup; checked_at: string } | undefined;
    if (row && row.checked_at >= fresh) {
      out.set(raw, row.grp);
      continue;
    }
    if (!resolver) {
      out.set(raw, row?.grp ?? 'other');
      continue;
    }
    try {
      const grp = groupByMx((await resolver.resolveMx(raw)).map((m) => m.exchange));
      db.prepare('INSERT INTO mailbox_providers (domain, grp, checked_at) VALUES (?,?,?) ON CONFLICT(domain) DO UPDATE SET grp = excluded.grp, checked_at = excluded.checked_at')
        .run(raw, grp, now());
      out.set(raw, grp);
    } catch {
      out.set(raw, row?.grp ?? 'other');
    }
  }
  return out;
}
