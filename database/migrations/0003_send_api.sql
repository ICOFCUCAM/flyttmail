-- The send API (WP 1.3): stored idempotent responses, and the plan features the send path checks.
--
-- Idempotency (contract: sendEmail, sendBatch). 0001 put the key on `messages`, which cannot hold a batch (one key,
-- many messages) or let a key be used again after its 24 hours. Keys therefore get their own table, keyed by
-- organization and key, holding the request's hash and the response to replay. The send transaction inserts the
-- key first: a concurrent request with the same key waits on the unique index until the first commits, then
-- replays its response, so one key creates one send (AC-1.08). `messages.idempotency_key` stays unused.
SET search_path = flyttmail, pg_temp;

CREATE TABLE idempotency_keys (
  organization_id   uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  idempotency_key   text NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 256 AND idempotency_key ~ '^[\x21-\x7E]+$'),
  request_hash      text NOT NULL,                        -- sha256 of the operation and the canonical body
  status_code       smallint,                             -- NULL until the response is stored, in the same transaction
  response          jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, idempotency_key)
);
CREATE INDEX idempotency_keys_created ON idempotency_keys (created_at);   -- retention purge (older than 24 hours)

ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON idempotency_keys
  USING (organization_id = current_org()) WITH CHECK (organization_id = current_org());
GRANT SELECT, INSERT, UPDATE, DELETE ON idempotency_keys TO flyttmail_app, flyttmail_service;

-- Plan features (prototype/src/config.ts PLANS). The send path checks `scheduling`. PROPOSED until B-01, like the
-- limits in 0002; change them in a new migration.
UPDATE plans SET features = '{}' WHERE id = 'free';
UPDATE plans SET features = '{"webhooks": true, "scheduling": true, "automations": true, "analytics": true, "broadcasts": true}'
  WHERE id IN ('developer', 'business', 'scale');
UPDATE plans SET features = '{"webhooks": true, "scheduling": true, "automations": true, "analytics": true, "broadcasts": true, "dedicated_ip": true}'
  WHERE id = 'enterprise';
