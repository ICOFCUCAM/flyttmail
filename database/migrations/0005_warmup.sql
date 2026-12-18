-- IP warm-up, per-provider limits, IP pools and dedicated IPs (WP 1.5; WP 5.4 part), ported from the prototype
-- (prototype/src/services/warmup.ts, mailbox-providers.ts). The rules live in packages/warmup.
SET search_path = flyttmail, pg_temp;

-- One row per sending IP pool, mailbox group and UTC day: the day's limit (fixed when the day's first email needs
-- it, from the day before), how much of it is used, and why the limit is what it is. mailbox_group 'all' is the
-- pool's total; 'gmail', 'microsoft' and 'yahoo' have their own limits as well. Platform data, not a tenant's:
-- no organization_id, and only the service role may touch it.
CREATE TABLE warmup_days (
  pool           text NOT NULL CHECK (pool ~ '^[a-z][a-z0-9-]{0,30}$'),
  mailbox_group  text NOT NULL CHECK (mailbox_group IN ('all', 'gmail', 'microsoft', 'yahoo')),
  day            date NOT NULL,
  step           integer NOT NULL CHECK (step >= 0),
  cap            integer NOT NULL CHECK (cap > 0),
  used           integer NOT NULL DEFAULT 0 CHECK (used >= 0),
  broadcast_used integer NOT NULL DEFAULT 0 CHECK (broadcast_used >= 0),
  reason         text NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pool, mailbox_group, day)
);

-- Which mailbox provider receives mail for a domain, from its MX records (business domains on Google Workspace or
-- Microsoft 365). Looked up once and kept for 7 days. Consumer domains are known by name and never stored.
CREATE TABLE mailbox_providers (
  domain         text PRIMARY KEY CHECK (domain = lower(domain)),
  mailbox_group  text NOT NULL CHECK (mailbox_group IN ('gmail', 'microsoft', 'yahoo', 'other')),
  checked_at     timestamptz NOT NULL DEFAULT now()
);

-- Dedicated IPs (plan feature dedicated_ip): a pool that belongs to one organization. That organization sends only
-- from its own pools; everyone else only from the pools no organization owns. Assigned by an operator.
CREATE TABLE dedicated_ip_pools (
  pool            text PRIMARY KEY CHECK (pool ~ '^[a-z][a-z0-9-]{0,30}$'),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  assigned_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dedicated_ip_pools_organization ON dedicated_ip_pools (organization_id);
-- Every table with organization_id is under forced RLS (architecture DD-01); a tenant could see only its own pools.
ALTER TABLE dedicated_ip_pools ENABLE ROW LEVEL SECURITY;
ALTER TABLE dedicated_ip_pools FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON dedicated_ip_pools USING (organization_id = current_org()) WITH CHECK (organization_id = current_org());

-- The pool a message was sent from, so its later bounces and complaints count against that IP's reputation.
ALTER TABLE messages ADD COLUMN ip_pool text;
CREATE INDEX messages_ip_pool ON messages (ip_pool) WHERE ip_pool IS NOT NULL;

-- A day's health: bounces and complaints by the day they happened.
CREATE INDEX email_events_reputation ON email_events (occurred_at) WHERE type IN ('bounced', 'complained');

GRANT SELECT, INSERT, UPDATE, DELETE ON warmup_days, mailbox_providers, dedicated_ip_pools TO flyttmail_service;
