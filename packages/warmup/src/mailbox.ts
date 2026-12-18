import { promises as dns } from 'node:dns';
import type { MailboxGroup } from './settings.ts';

// Which mailbox provider receives mail for a recipient domain: Gmail, Microsoft, Yahoo or other (ported from
// prototype/src/services/mailbox-providers.ts). Each of the big three judges a new sending IP on its own, so the
// warm-up limits them separately. Consumer domains are known by name; business domains on Google Workspace or
// Microsoft 365 (and Yahoo-hosted ones) by their MX records, looked up once and kept in mailbox_providers for 7 days.

/** Anything with a pg-style query: a pool or a client inside a transaction. */
export interface Queryable {
  query<R extends Record<string, any> = any>(text: string, values?: unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export interface MxResolver {
  resolveMx(domain: string): Promise<{ exchange: string; priority: number }[]>;
}

const CACHE_DAYS = 7;

/** By domain name alone; undefined when only the MX records can tell. */
export function groupByName(domain: string): MailboxGroup | undefined {
  const d = domain.toLowerCase();
  if (d === 'gmail.com' || d === 'googlemail.com') return 'gmail';
  if (/^(hotmail|outlook|live|msn|windowslive|passport)\.[a-z]{2,3}(\.[a-z]{2})?$/.test(d)) return 'microsoft';
  if (/^(yahoo|ymail|rocketmail)\.[a-z]{2,3}(\.[a-z]{2})?$/.test(d) || d === 'aol.com' || d === 'aim.com') return 'yahoo';
  return undefined;
}

/** By the host names of the domain's MX records (suffixes match on a label boundary). */
export function groupByMx(hosts: string[]): MailboxGroup {
  const h = hosts.map((x) => x.toLowerCase().replace(/\.$/, ''));
  if (h.some((x) => x === 'smtp.google.com' || x.endsWith('.google.com') || x.endsWith('.googlemail.com'))) return 'gmail';
  if (h.some((x) => x.endsWith('.protection.outlook.com') || x.endsWith('.outlook.com') || x.endsWith('.hotmail.com'))) return 'microsoft';
  if (h.some((x) => x.endsWith('.yahoodns.net') || x.endsWith('.aol.com'))) return 'yahoo';
  return 'other';
}

export const domainOf = (email: string) => email.slice(email.lastIndexOf('@') + 1).toLowerCase();

/** Without DNS: name rules, then the cache (however old), else "other". For reports and day health. */
export async function cachedGroups(db: Queryable, domains: string[]): Promise<Map<string, MailboxGroup>> {
  const out = new Map<string, MailboxGroup>();
  const unknown: string[] = [];
  for (const d of new Set(domains.map((x) => x.toLowerCase()))) {
    const g = groupByName(d);
    if (g) out.set(d, g);
    else unknown.push(d);
  }
  if (unknown.length > 0) {
    const rows = (await db.query<{ domain: string; mailbox_group: MailboxGroup }>('SELECT domain, mailbox_group FROM flyttmail.mailbox_providers WHERE domain = ANY($1)', [unknown])).rows;
    const cached = new Map(rows.map((r) => [r.domain, r.mailbox_group]));
    for (const d of unknown) out.set(d, cached.get(d) ?? 'other');
  }
  return out;
}

/** The system resolver, with a short timeout: a slow DNS answer must not hold up a send. */
export const systemResolver = (): MxResolver => {
  const r = new dns.Resolver({ timeout: 2000, tries: 2 });
  return { resolveMx: (d) => r.resolveMx(d) };
};

/** Classify domains, looking up MX records for unknown or stale ones. A failed lookup counts as "other", not cached. */
export async function classifyDomains(db: Queryable, domains: string[], resolver?: MxResolver): Promise<Map<string, MailboxGroup>> {
  const out = new Map<string, MailboxGroup>();
  const unknown: string[] = [];
  for (const d of new Set(domains.map((x) => x.toLowerCase()))) {
    const g = groupByName(d);
    if (g) out.set(d, g);
    else unknown.push(d);
  }
  if (unknown.length === 0) return out;
  const rows = (
    await db.query<{ domain: string; mailbox_group: MailboxGroup; fresh: boolean }>(
      `SELECT domain, mailbox_group, checked_at > now() - make_interval(days => $2) AS fresh FROM flyttmail.mailbox_providers WHERE domain = ANY($1)`,
      [unknown, CACHE_DAYS],
    )
  ).rows;
  const cached = new Map(rows.map((r) => [r.domain, r]));
  for (const d of unknown) {
    const row = cached.get(d);
    if (row?.fresh || !resolver) {
      out.set(d, row?.mailbox_group ?? 'other');
      continue;
    }
    try {
      const g = groupByMx((await resolver.resolveMx(d)).map((m) => m.exchange));
      await db.query(
        `INSERT INTO flyttmail.mailbox_providers (domain, mailbox_group, checked_at) VALUES ($1, $2, now())
         ON CONFLICT (domain) DO UPDATE SET mailbox_group = EXCLUDED.mailbox_group, checked_at = EXCLUDED.checked_at`,
        [d, g],
      );
      out.set(d, g);
    } catch {
      out.set(d, row?.mailbox_group ?? 'other');
    }
  }
  return out;
}
