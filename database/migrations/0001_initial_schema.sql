-- FlyttMail initial schema (WP 0.10). Plan §3.8 (Blueprint B §8): the 15 entity areas, a tenant identifier on every
-- customer-owned record, PostgreSQL row-level security alongside application authorization.
--
-- Conventions
--   * Every customer-owned table has organization_id uuid NOT NULL (nullable only where a row can belong to the
--     platform itself: transports, security_events).
--   * Child rows reference their parent with a composite foreign key (parent_id, organization_id), so a row can never
--     point at another tenant's row, not even when written by the BYPASSRLS service role.
--   * RLS is enabled and FORCED on every table that has organization_id (applied by the loop at the end), with one
--     policy: organization_id = flyttmail.current_org(). No tenant set means no rows.
--   * Status columns are text with CHECK constraints (easier to evolve than enum types).
--   * Message content and attachments live in object storage; tables hold metadata and storage keys (plan §3.8.3).
--
-- Runs as flyttmail_owner after database/bootstrap/roles.sql.

CREATE SCHEMA flyttmail;
SET search_path = flyttmail;

-- ---------------------------------------------------------------------------------------------------------------
-- Tenant context
-- ---------------------------------------------------------------------------------------------------------------

-- The tenant for the current transaction. Set it ONLY with set_config(..., true) / SET LOCAL (see
-- flyttmail.set_tenant), never per session: pooled connections are reused across tenants.
CREATE FUNCTION current_org() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT nullif(current_setting('flyttmail.organization_id', true), '')::uuid $$;

CREATE FUNCTION set_tenant(org uuid) RETURNS void
  LANGUAGE sql VOLATILE
  AS $$ SELECT set_config('flyttmail.organization_id', org::text, true) $$;

CREATE FUNCTION touch_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN NEW.updated_at := now(); RETURN NEW; END $$;

CREATE FUNCTION reject_change() RETURNS trigger
  LANGUAGE plpgsql
  AS $$ BEGIN RAISE EXCEPTION '% is append-only: % is not allowed', TG_TABLE_NAME, TG_OP USING ERRCODE = '42501'; END $$;

-- ---------------------------------------------------------------------------------------------------------------
-- Identity: users, organizations, memberships, roles
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE plans (
  id                text PRIMARY KEY,                     -- free, developer, business, scale, enterprise (plan §9.1)
  name              text NOT NULL,
  price_cents       integer,                              -- NULL = custom
  currency          text NOT NULL DEFAULT 'USD',
  monthly_emails    integer,                              -- NULL = custom
  daily_emails      integer,
  max_projects      integer,
  max_domains       integer,
  rate_per_second   integer,
  features          jsonb NOT NULL DEFAULT '{}',
  active            boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE organizations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name              text NOT NULL,
  plan_id           text NOT NULL REFERENCES plans(id),
  status            text NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active', 'suspended', 'closed')),
  suspended_reason  text,
  data_region       text NOT NULL DEFAULT 'eu',
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- A person. Global (one person can belong to several organizations); visible to a tenant only through a membership.
CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email             text NOT NULL,
  name              text,
  password_hash     text,                                 -- NULL when the user signs in only through SSO
  mfa_enabled       boolean NOT NULL DEFAULT false,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'locked', 'deleted')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_email_key ON users (lower(email));

-- Role catalogue (D-12 proposal). Global and read-only for tenants; custom roles can be added later.
CREATE TABLE roles (
  key               text PRIMARY KEY,                     -- owner, admin, developer, billing, read_only
  description       text NOT NULL,
  permissions       jsonb NOT NULL DEFAULT '[]'
);

CREATE TABLE memberships (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id           uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role_key          text NOT NULL REFERENCES roles(key),
  invited_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, user_id)
);

-- Projects: the pricing unit of plan §9.1 ("One project", "Multiple projects"); exact meaning is decision D-22.
CREATE TABLE projects (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Billing: plans (above), subscriptions, invoices, usage_records
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE subscriptions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id               text NOT NULL REFERENCES plans(id),
  status                text NOT NULL CHECK (status IN ('trialing', 'active', 'past_due', 'canceled')),
  current_period_start  timestamptz NOT NULL,
  current_period_end    timestamptz NOT NULL,
  external_ref          text,                             -- billing provider's id (B-02)
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE invoices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  subscription_id   uuid REFERENCES subscriptions(id),
  number            text,
  status            text NOT NULL CHECK (status IN ('draft', 'open', 'paid', 'void', 'uncollectible')),
  amount_cents      integer NOT NULL,
  currency          text NOT NULL,
  period_start      timestamptz,
  period_end        timestamptz,
  external_ref      text,
  issued_at         timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE usage_records (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  metric            text NOT NULL CHECK (metric IN ('emails_sent', 'emails_received', 'api_requests', 'storage_bytes', 'overage_emails')),
  period_start      timestamptz NOT NULL,
  period_end        timestamptz NOT NULL,
  quantity          bigint NOT NULL CHECK (quantity >= 0),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, metric, period_start)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Domains: domains, domain_verifications, dns_records
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE domains (
  id                      uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id         uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  domain_name             text NOT NULL,
  verification_status     text NOT NULL DEFAULT 'pending'
                          CHECK (verification_status IN ('pending', 'verified', 'failed', 'temporary_failure')),
  dkim_selector           text NOT NULL,
  dkim_public_key         text NOT NULL,
  dkim_private_key_ref    text NOT NULL,                  -- reference into KMS / secret store (S-09); never the key
  return_path_subdomain   text NOT NULL DEFAULT 'bounces',
  verified_at             timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  UNIQUE (organization_id, domain_name)
);

CREATE TABLE dns_records (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  domain_id         uuid NOT NULL,
  purpose           text NOT NULL CHECK (purpose IN ('dkim', 'spf', 'return_path', 'dmarc', 'mx_inbound', 'tracking')),
  record_type       text NOT NULL CHECK (record_type IN ('TXT', 'CNAME', 'MX')),
  name              text NOT NULL,
  value             text NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified', 'failed')),
  last_checked_at   timestamptz,
  FOREIGN KEY (domain_id, organization_id) REFERENCES domains(id, organization_id) ON DELETE CASCADE
);

CREATE TABLE domain_verifications (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  domain_id         uuid NOT NULL,
  result            text NOT NULL CHECK (result IN ('verified', 'failed', 'dns_changed', 'temporary_failure')),
  details           jsonb NOT NULL DEFAULT '{}',          -- per-record outcome
  checked_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (domain_id, organization_id) REFERENCES domains(id, organization_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------------------------------------------
-- API: api_keys, api_scopes, api_requests
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE api_keys (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id        uuid,
  name              text NOT NULL,
  prefix            text NOT NULL,                        -- shown in the console, e.g. "fm_live_ab12"
  key_hash          text NOT NULL UNIQUE,                 -- SHA-256 of the full key; the key itself is never stored
  domain_id         uuid,                                 -- optional restriction to one sending domain
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
  suspended_until   timestamptz,                          -- key-scoped enforcement with expiry (plan §5.5)
  expires_at        timestamptz,
  created_by        uuid REFERENCES users(id),
  last_used_at      timestamptz,
  revoked_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
  FOREIGN KEY (domain_id, organization_id) REFERENCES domains(id, organization_id)
);

CREATE TABLE api_scopes (
  organization_id   uuid NOT NULL,
  api_key_id        uuid NOT NULL,
  scope             text NOT NULL,                        -- e.g. emails:send, domains:read, full_access
  PRIMARY KEY (api_key_id, scope),
  FOREIGN KEY (api_key_id, organization_id) REFERENCES api_keys(id, organization_id) ON DELETE CASCADE
);

CREATE TABLE api_requests (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  api_key_id        uuid,
  method            text NOT NULL,
  path_template     text NOT NULL,                        -- route template, never the raw URL with query values
  status_code       smallint NOT NULL,
  duration_ms       integer NOT NULL,
  client_ip         inet,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX api_requests_org_time ON api_requests (organization_id, created_at);

-- ---------------------------------------------------------------------------------------------------------------
-- Templates: templates, template_versions
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE templates (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              text NOT NULL,
  engine            text NOT NULL DEFAULT 'variables' CHECK (engine IN ('variables', 'react_email', 'visual')),
  current_version   integer NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  UNIQUE (organization_id, name)
);

CREATE TABLE template_versions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  template_id       uuid NOT NULL,
  version           integer NOT NULL,
  subject           text NOT NULL,
  html              text,
  text              text,
  source            jsonb,                                -- React Email / visual builder document
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (template_id, version),
  FOREIGN KEY (template_id, organization_id) REFERENCES templates(id, organization_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------------------------------------------
-- Contacts: contacts, lists, segments, suppressions (+ list_contacts)
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE contacts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email             text NOT NULL,
  first_name        text,
  last_name         text,
  attributes        jsonb NOT NULL DEFAULT '{}',
  consent_status    text NOT NULL DEFAULT 'unknown'
                    CHECK (consent_status IN ('unknown', 'pending', 'confirmed', 'withdrawn')),
  consent_source    text,                                 -- how consent was captured; never inferred from opens/clicks
  consent_at        timestamptz,
  unsubscribed_at   timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);
CREATE UNIQUE INDEX contacts_org_email ON contacts (organization_id, lower(email));

CREATE TABLE lists (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              text NOT NULL,
  double_opt_in     boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);

CREATE TABLE list_contacts (
  organization_id   uuid NOT NULL,
  list_id           uuid NOT NULL,
  contact_id        uuid NOT NULL,
  added_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (list_id, contact_id),
  FOREIGN KEY (list_id, organization_id) REFERENCES lists(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (contact_id, organization_id) REFERENCES contacts(id, organization_id) ON DELETE CASCADE
);

CREATE TABLE segments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              text NOT NULL,
  definition        jsonb NOT NULL,                       -- filter tree over contact attributes and events
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);

CREATE TABLE suppressions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email             text NOT NULL,
  reason            text NOT NULL CHECK (reason IN ('hard_bounce', 'complaint', 'unsubscribe', 'manual')),
  stream            text CHECK (stream IN ('transactional', 'marketing')),  -- NULL = all streams
  source_message_id uuid,
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX suppressions_org_email_stream ON suppressions (organization_id, lower(email), coalesce(stream, '*'));

-- ---------------------------------------------------------------------------------------------------------------
-- Campaigns: campaigns, campaign_recipients
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE campaigns (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              text NOT NULL,
  domain_id         uuid NOT NULL,
  list_id           uuid,
  segment_id        uuid,
  template_id       uuid,
  from_address      text NOT NULL,
  subject           text NOT NULL,
  status            text NOT NULL DEFAULT 'draft'
                    CHECK (status IN ('draft', 'scheduled', 'sending', 'paused', 'sent', 'canceled', 'failed')),
  send_rate_per_minute integer,                           -- campaign throttling (WP 3.6)
  ab_test           jsonb,
  scheduled_at      timestamptz,
  started_at        timestamptz,
  completed_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  FOREIGN KEY (domain_id, organization_id) REFERENCES domains(id, organization_id),
  FOREIGN KEY (list_id, organization_id) REFERENCES lists(id, organization_id),
  FOREIGN KEY (segment_id, organization_id) REFERENCES segments(id, organization_id),
  FOREIGN KEY (template_id, organization_id) REFERENCES templates(id, organization_id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Email: messages, recipients, attachments
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE messages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  project_id        uuid,
  domain_id         uuid NOT NULL,
  api_key_id        uuid,
  campaign_id       uuid,
  stream            text NOT NULL DEFAULT 'transactional' CHECK (stream IN ('transactional', 'marketing', 'system')),
  message_status    text NOT NULL DEFAULT 'accepted' CHECK (message_status IN (
                      'accepted', 'queued', 'scheduled', 'sending', 'deferred', 'delivery_uncertain', 'sent',
                      'delivered', 'bounced', 'complained', 'failed', 'suppressed', 'canceled')),
  from_address      text NOT NULL,
  reply_to          text[] NOT NULL DEFAULT '{}',
  subject           text NOT NULL,
  content_ref       text,                                 -- object-storage key of the body (purged by retention)
  headers           jsonb NOT NULL DEFAULT '{}',
  tags              jsonb NOT NULL DEFAULT '[]',
  template_id       uuid,
  template_version  integer,
  idempotency_key   text,
  request_hash      text,                                 -- same key + different body → 409 (plan §3.4)
  provider_message_id text,
  scheduled_at      timestamptz,
  accepted_at       timestamptz NOT NULL DEFAULT now(),
  sent_at           timestamptz,
  content_purged_at timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  FOREIGN KEY (project_id, organization_id) REFERENCES projects(id, organization_id),
  FOREIGN KEY (domain_id, organization_id) REFERENCES domains(id, organization_id),
  FOREIGN KEY (api_key_id, organization_id) REFERENCES api_keys(id, organization_id),
  FOREIGN KEY (campaign_id, organization_id) REFERENCES campaigns(id, organization_id),
  FOREIGN KEY (template_id, organization_id) REFERENCES templates(id, organization_id)
);
CREATE UNIQUE INDEX messages_idempotency ON messages (organization_id, idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX messages_org_time ON messages (organization_id, accepted_at DESC);
CREATE INDEX messages_status ON messages (message_status) WHERE message_status IN ('accepted', 'queued', 'scheduled', 'deferred', 'delivery_uncertain');

CREATE TABLE recipients (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  message_id        uuid NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('to', 'cc', 'bcc')),   -- bcc is envelope-only, never a header
  email             text NOT NULL,
  contact_id        uuid,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN (
                      'pending', 'sent', 'delivered', 'deferred', 'bounced', 'complained', 'suppressed', 'failed')),
  last_event_at     timestamptz,
  UNIQUE (id, organization_id),
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (contact_id, organization_id) REFERENCES contacts(id, organization_id) ON DELETE SET NULL (contact_id)
);
CREATE INDEX recipients_message ON recipients (message_id);
CREATE INDEX recipients_email ON recipients (organization_id, lower(email));

CREATE TABLE attachments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  message_id        uuid NOT NULL,
  filename          text NOT NULL,
  content_type      text NOT NULL,
  size_bytes        bigint NOT NULL,
  sha256            text NOT NULL,
  storage_ref       text,                                 -- object-storage key; NULL once purged
  scan_status       text NOT NULL DEFAULT 'not_scanned' CHECK (scan_status IN ('not_scanned', 'clean', 'blocked', 'error')),
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE CASCADE
);

CREATE TABLE campaign_recipients (
  organization_id   uuid NOT NULL,
  campaign_id       uuid NOT NULL,
  contact_id        uuid NOT NULL,
  message_id        uuid,
  variant           text,                                 -- A/B variant
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'queued', 'skipped', 'sent', 'failed')),
  PRIMARY KEY (campaign_id, contact_id),
  FOREIGN KEY (campaign_id, organization_id) REFERENCES campaigns(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (contact_id, organization_id) REFERENCES contacts(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Delivery: transports, delivery_attempts, provider_events
-- ---------------------------------------------------------------------------------------------------------------

-- Platform transports have organization_id NULL (managed by the service role, invisible to tenants);
-- customer-managed transports (WP 4.8) belong to one organization.
CREATE TABLE transports (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid REFERENCES organizations(id) ON DELETE CASCADE,
  name              text NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('ses', 'postmark', 'smtp', 'own_mta', 'customer_smtp', 'customer_provider')),
  priority          integer NOT NULL DEFAULT 100,
  config            jsonb NOT NULL DEFAULT '{}',          -- non-secret settings only
  credentials_ref   text,                                 -- secret-store reference (S-08); never the credential
  enabled           boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE delivery_attempts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  message_id        uuid NOT NULL,
  transport_id      uuid REFERENCES transports(id),
  attempt_number    integer NOT NULL,
  smtp_stage        text CHECK (smtp_stage IN ('connect', 'auth', 'mail_from', 'rcpt_to', 'data', 'body', 'final_reply', 'api')),
  outcome           text NOT NULL CHECK (outcome IN ('sent', 'deferred', 'bounced', 'failed', 'uncertain')),
  response_code     text,
  response_text     text,
  routing_decision  jsonb,                                -- explainable router log (WP 4.3)
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE CASCADE
);
CREATE INDEX delivery_attempts_message ON delivery_attempts (message_id);

CREATE TABLE provider_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  message_id        uuid,
  transport_id      uuid REFERENCES transports(id),
  provider          text NOT NULL,
  event_type        text NOT NULL,                        -- raw provider type, normalised into email_events
  payload           jsonb NOT NULL,
  received_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------------------------------------------
-- Queues: scheduled_messages, retry_jobs, dead_letters (durable records; Redis/BullMQ holds the live jobs)
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE scheduled_messages (
  message_id        uuid PRIMARY KEY,
  organization_id   uuid NOT NULL,
  send_at           timestamptz NOT NULL,
  enqueued_at       timestamptz,
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE CASCADE
);
CREATE INDEX scheduled_messages_due ON scheduled_messages (send_at) WHERE enqueued_at IS NULL;

CREATE TABLE retry_jobs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('delivery', 'webhook', 'workflow_step')),
  ref_id            uuid NOT NULL,
  attempt           integer NOT NULL,
  run_at            timestamptz NOT NULL,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE dead_letters (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('delivery', 'webhook', 'workflow_step', 'event')),
  ref_id            uuid NOT NULL,
  reason            text NOT NULL,
  payload           jsonb NOT NULL DEFAULT '{}',
  created_at        timestamptz NOT NULL DEFAULT now(),
  replayed_at       timestamptz,
  replayed_by       uuid REFERENCES users(id)
);

-- Transactional outbox (plan §3.4): written in the same transaction as the state change, relayed to queues.
CREATE TABLE outbox (
  id                bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  topic             text NOT NULL,
  payload           jsonb NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  published_at      timestamptz
);
CREATE INDEX outbox_unpublished ON outbox (id) WHERE published_at IS NULL;

-- ---------------------------------------------------------------------------------------------------------------
-- Automation: workflows, workflow_runs, workflow_steps (+ workflow_run_steps for per-step history)
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE workflows (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name              text NOT NULL,
  trigger           jsonb NOT NULL,                       -- event or contact trigger
  status            text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'active', 'paused', 'archived')),
  version           integer NOT NULL DEFAULT 1,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);

CREATE TABLE workflow_steps (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  workflow_id       uuid NOT NULL,
  position          integer NOT NULL,
  kind              text NOT NULL CHECK (kind IN ('send', 'wait', 'condition', 'goal', 'exit')),
  config            jsonb NOT NULL,
  UNIQUE (id, organization_id),
  UNIQUE (workflow_id, position),
  FOREIGN KEY (workflow_id, organization_id) REFERENCES workflows(id, organization_id) ON DELETE CASCADE
);

CREATE TABLE workflow_runs (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  workflow_id       uuid NOT NULL,
  contact_id        uuid,
  status            text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'waiting', 'completed', 'exited', 'canceled', 'failed')),
  current_step      integer NOT NULL DEFAULT 0,
  next_run_at       timestamptz,
  context           jsonb NOT NULL DEFAULT '{}',
  started_at        timestamptz NOT NULL DEFAULT now(),
  finished_at       timestamptz,
  UNIQUE (id, organization_id),
  FOREIGN KEY (workflow_id, organization_id) REFERENCES workflows(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (contact_id, organization_id) REFERENCES contacts(id, organization_id) ON DELETE CASCADE
);

CREATE TABLE workflow_run_steps (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  run_id            uuid NOT NULL,
  step_id           uuid NOT NULL,
  attempt           integer NOT NULL DEFAULT 1,
  outcome           text NOT NULL CHECK (outcome IN ('completed', 'skipped', 'branched', 'failed', 'retrying')),
  message_id        uuid,
  details           jsonb NOT NULL DEFAULT '{}',
  executed_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (run_id, organization_id) REFERENCES workflow_runs(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (step_id, organization_id) REFERENCES workflow_steps(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Webhooks: webhook_endpoints, webhook_deliveries
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE webhook_endpoints (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  url               text NOT NULL,
  event_types       text[] NOT NULL,
  signing_secret_ref text NOT NULL,                       -- secret-store reference (S-09); never the secret
  enabled           boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id)
);

CREATE TABLE webhook_deliveries (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),   -- unique per delivery: receivers dedupe on it
  organization_id   uuid NOT NULL,
  endpoint_id       uuid NOT NULL,
  event_id          uuid NOT NULL,
  event_type        text NOT NULL,
  status            text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'retrying', 'failed')),
  attempts          integer NOT NULL DEFAULT 0,
  next_attempt_at   timestamptz,
  last_status_code  smallint,
  last_error        text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (endpoint_id, organization_id) REFERENCES webhook_endpoints(id, organization_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------------------------------------------
-- Analytics: email_events, delivery_metrics
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE email_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  message_id        uuid NOT NULL,
  recipient_id      uuid,
  type              text NOT NULL CHECK (type IN (
                      'accepted', 'queued', 'scheduled', 'sent', 'delivered', 'deferred', 'bounced', 'complained',
                      'failed', 'suppressed', 'canceled', 'opened', 'clicked', 'unsubscribed')),
  machine_generated boolean,                              -- open/click signal quality (plan §2.7); NULL = unknown
  data              jsonb NOT NULL DEFAULT '{}',
  occurred_at       timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (message_id, organization_id) REFERENCES messages(id, organization_id) ON DELETE CASCADE,
  FOREIGN KEY (recipient_id, organization_id) REFERENCES recipients(id, organization_id) ON DELETE CASCADE
);
CREATE INDEX email_events_message ON email_events (message_id, occurred_at);
CREATE INDEX email_events_org_time ON email_events (organization_id, occurred_at);

CREATE TABLE delivery_metrics (
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  day               date NOT NULL,
  stream            text NOT NULL,
  mailbox_provider  text NOT NULL DEFAULT 'other',        -- gmail, outlook, yahoo, other
  sent              integer NOT NULL DEFAULT 0,
  delivered         integer NOT NULL DEFAULT 0,
  bounced           integer NOT NULL DEFAULT 0,
  complained        integer NOT NULL DEFAULT 0,
  deferred          integer NOT NULL DEFAULT 0,
  PRIMARY KEY (organization_id, day, stream, mailbox_provider)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Security: security_events, abuse_cases, policy_actions
-- ---------------------------------------------------------------------------------------------------------------

-- Append-only (UPDATE and DELETE rejected for every role). Metadata only, never message content (plan §5.6).
-- organization_id is NULL for events without a tenant (for example credential stuffing from one IP).
CREATE TABLE security_events (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid REFERENCES organizations(id),
  type              text NOT NULL,
  severity          text NOT NULL CHECK (severity IN ('info', 'warning', 'critical')),
  details           jsonb NOT NULL DEFAULT '{}',
  created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX security_events_org_time ON security_events (organization_id, created_at);

-- Forwarding receipts kept separately so security_events itself never changes.
CREATE TABLE security_event_forwards (
  event_id          uuid PRIMARY KEY REFERENCES security_events(id),
  destination       text NOT NULL DEFAULT 'opalava',
  forwarded_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE abuse_cases (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  status            text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'investigating', 'resolved', 'restored')),
  summary           text NOT NULL,
  event_ids         uuid[] NOT NULL DEFAULT '{}',
  opened_at         timestamptz NOT NULL DEFAULT now(),
  closed_at         timestamptz,
  closed_by         uuid REFERENCES users(id),
  UNIQUE (id, organization_id)
);

-- Enforcement actions (plan §5.2, §5.5): scoped, with reason code, expiry and administrator override.
CREATE TABLE policy_actions (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  abuse_case_id     uuid,
  action            text NOT NULL CHECK (action IN ('allow', 'rate_limit', 'quarantine', 'block', 'alert')),
  scope             text NOT NULL CHECK (scope IN ('message', 'api_key', 'domain', 'campaign', 'stream', 'tenant')),
  target_id         uuid,
  reason_code       text NOT NULL,
  issued_by         text NOT NULL CHECK (issued_by IN ('platform_rules', 'opalava', 'administrator')),
  parameters        jsonb NOT NULL DEFAULT '{}',          -- e.g. reduced rate
  expires_at        timestamptz,
  overridden_at     timestamptz,
  overridden_by     uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
  FOREIGN KEY (abuse_case_id, organization_id) REFERENCES abuse_cases(id, organization_id)
);

-- ---------------------------------------------------------------------------------------------------------------
-- Inbound: inbound_messages, inbound_attachments, routes
-- ---------------------------------------------------------------------------------------------------------------

CREATE TABLE routes (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  domain_id         uuid NOT NULL,
  match_local_part  text NOT NULL DEFAULT '*',
  action            text NOT NULL CHECK (action IN ('webhook', 'store', 'ticket', 'drop')),
  destination       jsonb NOT NULL DEFAULT '{}',
  enabled           boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  FOREIGN KEY (domain_id, organization_id) REFERENCES domains(id, organization_id) ON DELETE CASCADE
);

CREATE TABLE inbound_messages (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  route_id          uuid,
  from_address      text NOT NULL,
  to_addresses      text[] NOT NULL,
  subject           text,
  authentication    jsonb NOT NULL DEFAULT '{}',          -- SPF, DKIM, DMARC results
  content_ref       text,
  in_reply_to_message_id uuid,
  status            text NOT NULL DEFAULT 'received' CHECK (status IN ('received', 'routed', 'failed', 'dropped')),
  received_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, organization_id),
  FOREIGN KEY (route_id, organization_id) REFERENCES routes(id, organization_id),
  FOREIGN KEY (in_reply_to_message_id, organization_id) REFERENCES messages(id, organization_id)
);

CREATE TABLE inbound_attachments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id   uuid NOT NULL,
  inbound_message_id uuid NOT NULL,
  filename          text,
  content_type      text NOT NULL,
  size_bytes        bigint NOT NULL,
  sha256            text NOT NULL,
  storage_ref       text,
  scan_status       text NOT NULL DEFAULT 'not_scanned' CHECK (scan_status IN ('not_scanned', 'clean', 'blocked', 'error')),
  FOREIGN KEY (inbound_message_id, organization_id) REFERENCES inbound_messages(id, organization_id) ON DELETE CASCADE
);

-- ---------------------------------------------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------------------------------------------

CREATE TRIGGER security_events_append_only BEFORE UPDATE OR DELETE ON security_events
  FOR EACH ROW EXECUTE FUNCTION reject_change();
CREATE TRIGGER security_events_no_truncate BEFORE TRUNCATE ON security_events
  FOR EACH STATEMENT EXECUTE FUNCTION reject_change();

DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.table_name FROM information_schema.columns c
           WHERE c.table_schema = 'flyttmail' AND c.column_name = 'updated_at'
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON flyttmail.%I FOR EACH ROW EXECUTE FUNCTION flyttmail.touch_updated_at()',
                   t || '_touch_updated_at', t);
  END LOOP;
END
$$;

-- ---------------------------------------------------------------------------------------------------------------
-- Row-level security
-- ---------------------------------------------------------------------------------------------------------------

-- Every table with organization_id: RLS enabled AND forced, one tenant policy for all commands.
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.table_name FROM information_schema.columns c
           JOIN information_schema.tables tb ON tb.table_schema = c.table_schema AND tb.table_name = c.table_name
           WHERE c.table_schema = 'flyttmail' AND c.column_name = 'organization_id' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE flyttmail.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE flyttmail.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY tenant_isolation ON flyttmail.%I USING (organization_id = flyttmail.current_org()) '
                   'WITH CHECK (organization_id = flyttmail.current_org())', t);
  END LOOP;
END
$$;

-- organizations: a tenant sees only itself.
ALTER TABLE organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE organizations FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON organizations
  USING (id = current_org()) WITH CHECK (id = current_org());

-- users: visible only through a membership in the current tenant.
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
ALTER TABLE users FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_members ON users
  USING (EXISTS (SELECT 1 FROM memberships m WHERE m.user_id = users.id AND m.organization_id = current_org()));

-- security_event_forwards: no organization_id of its own; tenants have no access (no grant), service role only.

-- ---------------------------------------------------------------------------------------------------------------
-- Pre-tenant lookups (security definer, owned by flyttmail_auth)
-- ---------------------------------------------------------------------------------------------------------------

-- Resolves an API key hash to its organization before any tenant is known. Returns nothing for unknown, revoked,
-- expired or currently suspended keys, or keys of a closed organization. The caller then sets the tenant.
CREATE FUNCTION authenticate_api_key(p_key_hash text)
  RETURNS TABLE (api_key_id uuid, organization_id uuid, organization_status text, domain_id uuid, scopes text[])
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = flyttmail, pg_temp
  AS $$
    SELECT k.id, k.organization_id, o.status, k.domain_id,
           coalesce(array_agg(s.scope ORDER BY s.scope) FILTER (WHERE s.scope IS NOT NULL), '{}')
    FROM api_keys k
    JOIN organizations o ON o.id = k.organization_id
    LEFT JOIN api_scopes s ON s.api_key_id = k.id
    WHERE k.key_hash = p_key_hash
      AND k.status <> 'revoked'
      AND (k.expires_at IS NULL OR k.expires_at > now())
      AND NOT (k.status = 'suspended' AND (k.suspended_until IS NULL OR k.suspended_until > now()))
      AND o.status <> 'closed'
    GROUP BY k.id, o.status
  $$;

-- Console login: the user's id and password hash for an email, plus the organizations they belong to.
CREATE FUNCTION find_user_for_login(p_email text)
  RETURNS TABLE (user_id uuid, password_hash text, mfa_enabled boolean, user_status text, organization_ids uuid[])
  LANGUAGE sql STABLE SECURITY DEFINER
  SET search_path = flyttmail, pg_temp
  AS $$
    SELECT u.id, u.password_hash, u.mfa_enabled, u.status,
           coalesce(array_agg(m.organization_id) FILTER (WHERE m.organization_id IS NOT NULL), '{}')
    FROM users u LEFT JOIN memberships m ON m.user_id = u.id
    WHERE lower(u.email) = lower(p_email)
    GROUP BY u.id
  $$;

-- A new function owner needs CREATE on the schema at the moment of transfer; it is revoked straight after.
GRANT USAGE, CREATE ON SCHEMA flyttmail TO flyttmail_auth;
ALTER FUNCTION authenticate_api_key(text) OWNER TO flyttmail_auth;
ALTER FUNCTION find_user_for_login(text) OWNER TO flyttmail_auth;
REVOKE CREATE ON SCHEMA flyttmail FROM flyttmail_auth;
REVOKE ALL ON FUNCTION authenticate_api_key(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION find_user_for_login(text) FROM PUBLIC;

-- ---------------------------------------------------------------------------------------------------------------
-- Privileges
-- ---------------------------------------------------------------------------------------------------------------

REVOKE ALL ON SCHEMA flyttmail FROM PUBLIC;
GRANT USAGE ON SCHEMA flyttmail TO flyttmail_app, flyttmail_service, flyttmail_auth;

-- Application role: DML on tenant tables (RLS decides which rows), read-only catalogues.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA flyttmail TO flyttmail_app;
REVOKE ALL ON plans, roles, transports, security_event_forwards FROM flyttmail_app;
GRANT SELECT ON plans, roles TO flyttmail_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON transports TO flyttmail_app;    -- RLS: only the tenant's own transports
REVOKE INSERT, DELETE ON organizations FROM flyttmail_app;              -- tenants are provisioned by the service role
REVOKE INSERT, UPDATE, DELETE ON users FROM flyttmail_app;              -- identity changes go through identity-service
REVOKE UPDATE, DELETE ON security_events FROM flyttmail_app;
GRANT EXECUTE ON FUNCTION authenticate_api_key(text), find_user_for_login(text) TO flyttmail_app;
GRANT EXECUTE ON FUNCTION current_org(), set_tenant(uuid) TO flyttmail_app, flyttmail_service, flyttmail_auth;

-- Service role: cross-tenant workers.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA flyttmail TO flyttmail_service;
REVOKE UPDATE, DELETE ON security_events FROM flyttmail_service;

-- Identity sequences
GRANT USAGE ON ALL SEQUENCES IN SCHEMA flyttmail TO flyttmail_app, flyttmail_service;

-- Auth role: read access needed by the lookup functions only.
GRANT SELECT ON api_keys, api_scopes, organizations, users, memberships TO flyttmail_auth;

-- Default role catalogue (D-12 proposal).
INSERT INTO roles (key, description) VALUES
  ('owner', 'Full control, including billing and deleting the organization'),
  ('admin', 'Manage members, domains, keys and settings'),
  ('developer', 'Manage API keys, domains, templates and webhooks; send email'),
  ('billing', 'View usage; manage subscription and invoices'),
  ('read_only', 'View everything; change nothing');

-- Proposed plans (plan §9.1). Prices and allowances are pending B-01.
INSERT INTO plans (id, name, price_cents, monthly_emails, max_projects) VALUES
  ('free', 'Free', 0, 3000, 1),
  ('developer', 'Developer', 1900, 20000, NULL),
  ('business', 'Business', 7900, 100000, NULL),
  ('scale', 'Scale', 24900, 500000, NULL),
  ('enterprise', 'Enterprise', NULL, NULL, NULL);
