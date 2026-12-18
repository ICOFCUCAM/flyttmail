// SQLite storage (node:sqlite). Schema is applied idempotently at startup.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = DatabaseSync;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;
PRAGMA busy_timeout = 5000;

CREATE TABLE IF NOT EXISTS accounts (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'starter',
  suspended_reason TEXT,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  permission TEXT NOT NULL DEFAULT 'full',
  domain_id TEXT,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS domains (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  dkim_selector TEXT NOT NULL,
  dkim_private_key TEXT NOT NULL,
  dkim_public_key TEXT NOT NULL,
  open_tracking INTEGER NOT NULL DEFAULT 0,
  click_tracking INTEGER NOT NULL DEFAULT 0,
  records_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  verified_at TEXT,
  last_checked_at TEXT,
  UNIQUE(account_id, name)
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  html TEXT,
  text TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(account_id, name)
);

CREATE TABLE IF NOT EXISTS template_versions (
  id TEXT PRIMARY KEY,
  template_id TEXT NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
  version INTEGER NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  html TEXT,
  text TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(template_id, version)
);

CREATE TABLE IF NOT EXISTS audiences (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS contacts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  audience_id TEXT NOT NULL REFERENCES audiences(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  first_name TEXT,
  last_name TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  unsubscribed INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(audience_id, email)
);

CREATE TABLE IF NOT EXISTS broadcasts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  audience_id TEXT NOT NULL REFERENCES audiences(id),
  name TEXT NOT NULL,
  from_addr TEXT NOT NULL,
  reply_to TEXT,
  subject TEXT NOT NULL,
  html TEXT,
  text TEXT,
  segment_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'draft',
  scheduled_at TEXT,
  total_recipients INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);

CREATE TABLE IF NOT EXISTS emails (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  domain_id TEXT REFERENCES domains(id),
  broadcast_id TEXT,
  contact_id TEXT,
  from_addr TEXT NOT NULL,
  to_json TEXT NOT NULL,
  cc_json TEXT NOT NULL DEFAULT '[]',
  bcc_json TEXT NOT NULL DEFAULT '[]',
  reply_to_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL,
  html TEXT,
  text TEXT,
  headers_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  attachments_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL,
  scheduled_at TEXT,
  next_attempt_at TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  pending_recipients_json TEXT,
  last_error TEXT,
  message_id TEXT,
  provider TEXT,
  ip_pool TEXT,
  idempotency_key TEXT,
  created_at TEXT NOT NULL,
  sent_at TEXT
);
CREATE INDEX IF NOT EXISTS emails_due ON emails(status, next_attempt_at);
CREATE INDEX IF NOT EXISTS emails_account ON emails(account_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS emails_idempotency ON emails(account_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS email_events (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  email_id TEXT NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
  type TEXT NOT NULL,
  recipient TEXT,
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_email ON email_events(email_id, created_at);
CREATE INDEX IF NOT EXISTS events_account ON email_events(account_id, type, created_at);

CREATE TABLE IF NOT EXISTS suppressions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  reason TEXT NOT NULL,
  detail TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(account_id, email)
);

CREATE TABLE IF NOT EXISTS webhooks (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  events_json TEXT NOT NULL,
  secret TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id TEXT PRIMARY KEY,
  webhook_id TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT NOT NULL,
  response_status INTEGER,
  last_error TEXT,
  created_at TEXT NOT NULL,
  delivered_at TEXT
);
CREATE INDEX IF NOT EXISTS webhook_due ON webhook_deliveries(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS automations (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  trigger_value TEXT,
  steps_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS automation_runs (
  id TEXT PRIMARY KEY,
  automation_id TEXT NOT NULL REFERENCES automations(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  email TEXT NOT NULL,
  data_json TEXT NOT NULL DEFAULT '{}',
  step_index INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  next_run_at TEXT NOT NULL,
  last_error TEXT,
  created_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS automation_runs_due ON automation_runs(status, next_run_at);

-- Security and abuse signals (forwarded to OPALAVA when OPALAVA_WEBHOOK_URL is set).
CREATE TABLE IF NOT EXISTS security_events (
  id TEXT PRIMARY KEY,
  account_id TEXT,
  type TEXT NOT NULL,
  severity TEXT NOT NULL,
  details_json TEXT NOT NULL DEFAULT '{}',
  forwarded INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS security_events_forward ON security_events(forwarded, created_at);
CREATE INDEX IF NOT EXISTS security_events_account ON security_events(account_id, created_at);

CREATE TABLE IF NOT EXISTS usage_daily (
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  emails INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, day)
);

-- IP warm-up (services/warmup.ts): one row per UTC day for the own sending IPs in total (pool 'own')
-- and for each separately limited mailbox provider (pool 'own:gmail', 'own:microsoft', 'own:yahoo').
-- used/broadcast_used count recipients reserved or accepted; cap is fixed when the day starts.
CREATE TABLE IF NOT EXISTS warmup_days (
  pool TEXT NOT NULL,
  day TEXT NOT NULL,
  step INTEGER NOT NULL,
  cap INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  broadcast_used INTEGER NOT NULL DEFAULT 0,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (pool, day)
);

-- Dedicated IPs: an IP pool (WARMUP_IP_POOLS) that only this account sends from (services/warmup.ts).
CREATE TABLE IF NOT EXISTS ip_pool_accounts (
  pool TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  assigned_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ip_pool_accounts_account ON ip_pool_accounts(account_id);

-- Mailbox provider of recipient domains found from MX records (services/mailbox-providers.ts).
CREATE TABLE IF NOT EXISTS mailbox_providers (
  domain TEXT PRIMARY KEY,
  grp TEXT NOT NULL,
  checked_at TEXT NOT NULL
);
`;

export function openDatabase(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  // Columns added after a table first shipped (CREATE TABLE IF NOT EXISTS leaves old tables as they are).
  const emailColumns = (db.prepare('PRAGMA table_info(emails)').all() as { name: string }[]).map((c) => c.name);
  if (!emailColumns.includes('ip_pool')) db.exec('ALTER TABLE emails ADD COLUMN ip_pool TEXT');
  return db;
}

/** Run fn inside a transaction (node:sqlite has no helper for this). */
export function transaction<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
