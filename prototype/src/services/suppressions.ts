import type { DB } from '../db.ts';
import { newId, now } from '../lib/util.ts';

export type SuppressionReason = 'bounce' | 'complaint' | 'unsubscribe' | 'manual';

export function suppress(db: DB, accountId: string, email: string, reason: SuppressionReason, detail?: string): void {
  db.prepare(
    `INSERT INTO suppressions (id, account_id, email, reason, detail, created_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(account_id, email) DO UPDATE SET reason = excluded.reason, detail = excluded.detail`,
  ).run(newId('sup'), accountId, email.toLowerCase(), reason, detail ?? null, now());
}

export function suppressedSet(db: DB, accountId: string, emails: string[]): Set<string> {
  if (emails.length === 0) return new Set();
  const placeholders = emails.map(() => '?').join(',');
  const rows = db
    .prepare(`SELECT email FROM suppressions WHERE account_id = ? AND email IN (${placeholders})`)
    .all(accountId, ...emails.map((e) => e.toLowerCase())) as { email: string }[];
  return new Set(rows.map((r) => r.email));
}
