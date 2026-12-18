// Abuse prevention and security signals: the in-platform half of OPALAVA protection.
// Content is screened on the way in; sending behaviour is watched continuously; an account that
// trips a threshold is suspended automatically (its queued mail is held) and administrators are alerted.
import type { DB } from '../db.ts';
import type { Config } from '../config.ts';
import { ApiError, hmac, newId, now } from '../lib/util.ts';
import type { PreparedEmail } from './emails.ts';

export type Severity = 'info' | 'warning' | 'critical';

export function securityEvent(db: DB, accountId: string | null, type: string, severity: Severity, details: Record<string, unknown> = {}): void {
  db.prepare('INSERT INTO security_events (id, account_id, type, severity, details_json, created_at) VALUES (?,?,?,?,?,?)').run(
    newId('sec'),
    accountId,
    type,
    severity,
    JSON.stringify(details),
    now(),
  );
}

export function suspendAccount(db: DB, accountId: string, reason: string, details: Record<string, unknown> = {}): void {
  const res = db.prepare("UPDATE accounts SET status = 'suspended', suspended_reason = ? WHERE id = ? AND status = 'active'").run(reason, accountId);
  if (res.changes === 1) securityEvent(db, accountId, 'account.suspended', 'critical', { reason, ...details });
}

// ---- Content screening ------------------------------------------------------------------------

const DANGEROUS_EXTENSIONS = new Set([
  'exe', 'scr', 'bat', 'cmd', 'com', 'pif', 'vbs', 'vbe', 'js', 'jse', 'wsf', 'wsh', 'hta', 'msi', 'msp', 'jar', 'ps1', 'psm1', 'lnk', 'reg', 'cpl', 'dll', 'iso', 'img', 'vhd',
]);
const MACRO_EXTENSIONS = new Set(['docm', 'xlsm', 'pptm', 'dotm', 'xltm']);

/** Magic bytes of Windows executables (MZ) and other formats that should never be attached. */
function looksExecutable(base64: string): boolean {
  const head = Buffer.from(base64.slice(0, 8), 'base64');
  return head[0] === 0x4d && head[1] === 0x5a;
}

export function screenContent(config: Config, accountId: string, db: DB, email: PreparedEmail): void {
  for (const a of email.attachments) {
    const ext = a.filename.toLowerCase().split('.').pop() ?? '';
    if (DANGEROUS_EXTENSIONS.has(ext) || MACRO_EXTENSIONS.has(ext) || looksExecutable(a.content)) {
      securityEvent(db, accountId, 'content.blocked_attachment', 'warning', { filename: a.filename, email_id: email.id });
      throw new ApiError(422, 'attachment_blocked', `Attachment ${a.filename} is not allowed (executable or macro-enabled file)`);
    }
  }
  const body = `${email.html ?? ''}\n${email.text ?? ''}`;
  for (const m of body.matchAll(/https?:\/\/([^\/\s"'<>?#:]+)/gi)) {
    const host = m[1].toLowerCase();
    const blocked = config.blockedLinkDomains.some((d) => host === d || host.endsWith(`.${d}`));
    if (blocked) {
      securityEvent(db, accountId, 'content.blocked_link', 'warning', { host, email_id: email.id });
      throw new ApiError(422, 'link_blocked', `Links to ${host} are not allowed`);
    }
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      // Bare-IP links are a classic phishing marker: allowed, but reported.
      securityEvent(db, accountId, 'content.ip_link', 'info', { host, email_id: email.id });
    }
  }
}

// ---- Behaviour monitoring ---------------------------------------------------------------------

export interface AbuseThresholds {
  /** Suspend when the last hour exceeds this multiple of the account's 7-day hourly average... */
  volumeSpikeFactor: number;
  /** ...and is at least this many emails (so new accounts can send their first batch). */
  volumeSpikeFloor: number;
  bounceRate: number;
  bounceMinSample: number;
  complaintRate: number;
  complaintMinSample: number;
}

export const DEFAULT_THRESHOLDS: AbuseThresholds = {
  volumeSpikeFactor: 10,
  volumeSpikeFloor: 500,
  bounceRate: 0.1, // 10% hard bounces in 24h: list is bought or scraped
  bounceMinSample: 100,
  complaintRate: 0.003, // 0.3%: the line Gmail and Yahoo enforce for bulk senders
  complaintMinSample: 300,
};

/** Evaluate every active account that sent in the last 24h. Run periodically by the worker. */
export function evaluateAccounts(db: DB, t: AbuseThresholds = DEFAULT_THRESHOLDS): string[] {
  const hourAgo = new Date(Date.now() - 3600_000).toISOString();
  const dayAgo = new Date(Date.now() - 86400_000).toISOString();
  const weekAgo = new Date(Date.now() - 7 * 86400_000).toISOString();
  const accounts = db
    .prepare("SELECT DISTINCT e.account_id AS id FROM emails e JOIN accounts a ON a.id = e.account_id WHERE a.status = 'active' AND e.created_at >= ?")
    .all(dayAgo) as { id: string }[];
  const suspended: string[] = [];
  for (const { id } of accounts) {
    const lastHour = (db.prepare('SELECT COUNT(*) AS n FROM emails WHERE account_id = ? AND created_at >= ?').get(id, hourAgo) as { n: number }).n;
    const lastWeek = (db.prepare('SELECT COUNT(*) AS n FROM emails WHERE account_id = ? AND created_at >= ? AND created_at < ?').get(id, weekAgo, hourAgo) as { n: number }).n;
    const hourlyAvg = lastWeek / (7 * 24);
    if (lastHour >= t.volumeSpikeFloor && lastHour > hourlyAvg * t.volumeSpikeFactor) {
      suspendAccount(db, id, 'abnormal_volume', { last_hour: lastHour, hourly_average: Math.round(hourlyAvg * 10) / 10 });
      suspended.push(id);
      continue;
    }
    const counts = Object.fromEntries(
      (db
        .prepare("SELECT type, COUNT(*) AS n FROM email_events WHERE account_id = ? AND created_at >= ? AND type IN ('email.delivered','email.sent','email.bounced','email.complained') GROUP BY type")
        .all(id, dayAgo) as { type: string; n: number }[]).map((r) => [r.type, r.n]),
    );
    const delivered = (counts['email.delivered'] ?? 0) + (counts['email.sent'] ?? 0);
    const bounced = counts['email.bounced'] ?? 0;
    const complained = counts['email.complained'] ?? 0;
    const attempted = delivered + bounced;
    if (attempted >= t.bounceMinSample && bounced / attempted > t.bounceRate) {
      suspendAccount(db, id, 'high_bounce_rate', { bounced, attempted });
      suspended.push(id);
    } else if (delivered >= t.complaintMinSample && complained / delivered > t.complaintRate) {
      suspendAccount(db, id, 'high_complaint_rate', { complained, delivered });
      suspended.push(id);
    }
  }
  return suspended;
}

/** Push unforwarded security events to OPALAVA, signed like customer webhooks. */
export async function forwardSecurityEvents(db: DB, config: Config, fetchImpl: typeof fetch = fetch): Promise<number> {
  if (!config.opalavaWebhookUrl) return 0;
  const rows = db.prepare('SELECT * FROM security_events WHERE forwarded = 0 ORDER BY created_at LIMIT 200').all() as {
    id: string;
    account_id: string | null;
    type: string;
    severity: string;
    details_json: string;
    created_at: string;
  }[];
  if (rows.length === 0) return 0;
  const body = JSON.stringify({
    source: 'flyttmail',
    events: rows.map((r) => ({ id: r.id, account_id: r.account_id, type: r.type, severity: r.severity, details: JSON.parse(r.details_json), created_at: r.created_at })),
  });
  const ts = Math.floor(Date.now() / 1000);
  try {
    const res = await fetchImpl(config.opalavaWebhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-flyttmail-signature': `t=${ts},v1=${hmac(config.opalavaSecret, `${ts}.${body}`)}` },
      body,
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return 0;
  } catch {
    return 0; // retried on the next pass
  }
  const mark = db.prepare('UPDATE security_events SET forwarded = 1 WHERE id = ?');
  for (const r of rows) mark.run(r.id);
  return rows.length;
}

// ---- Credential abuse -------------------------------------------------------------------------

const failedAuth = new Map<string, { count: number; since: number; reported: boolean }>();

/** Count invalid API keys per client IP; report bursts that look like credential stuffing. */
export function recordFailedAuth(db: DB, ip: string): void {
  const t = Date.now();
  const entry = failedAuth.get(ip);
  const e = entry && t - entry.since < 600_000 ? entry : { count: 0, since: t, reported: false };
  e.count++;
  failedAuth.set(ip, e);
  if (e.count >= 20 && !e.reported) {
    e.reported = true;
    securityEvent(db, null, 'auth.credential_stuffing', 'critical', { ip, failures: e.count, window_seconds: 600 });
  }
}
