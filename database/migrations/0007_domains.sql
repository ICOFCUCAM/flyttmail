-- 0007: sending domains on the new stack (WP 1.2). A domain is added with its DKIM key (the private key in the secret
-- store, S-09), the DNS records to publish, and a check of those records on request and on a schedule. Deleting a
-- domain keeps the row (messages sent from it keep their history, contract deleteDomain); a deleted domain sends
-- nothing more and can be added again. Each check is kept in domain_verifications; a check that changes the
-- domain's standing is announced to webhooks (domain.verified, domain.failed, domain.dns_changed).

ALTER TABLE domains
  ADD COLUMN open_tracking   boolean NOT NULL DEFAULT false,
  ADD COLUMN click_tracking  boolean NOT NULL DEFAULT false,
  ADD COLUMN last_checked_at timestamptz,
  -- When the scheduler checks the records next; NULL once deleted.
  ADD COLUMN next_check_at   timestamptz DEFAULT now(),
  ADD COLUMN deleted_at      timestamptz,
  ADD CONSTRAINT domains_name_form CHECK (domain_name = lower(domain_name) AND domain_name !~ '\.$' AND length(domain_name) BETWEEN 3 AND 253),
  ADD CONSTRAINT domains_return_path_form CHECK (return_path_subdomain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$'),
  DROP CONSTRAINT domains_organization_id_domain_name_key;
-- One live domain of a name per organization; a deleted one does not block adding it again.
CREATE UNIQUE INDEX domains_org_name_live ON domains (organization_id, domain_name) WHERE deleted_at IS NULL;
CREATE INDEX domains_org_list ON domains (organization_id, created_at DESC, id DESC) WHERE deleted_at IS NULL;
CREATE INDEX domains_due ON domains (next_check_at) WHERE deleted_at IS NULL;

ALTER TABLE dns_records
  ADD COLUMN priority integer CHECK (priority IS NULL OR priority >= 0),
  ADD COLUMN required boolean NOT NULL DEFAULT true,
  ADD CONSTRAINT dns_records_mx_priority CHECK ((record_type = 'MX') = (priority IS NOT NULL)),
  ADD CONSTRAINT dns_records_once UNIQUE (domain_id, purpose, name);

ALTER TABLE domain_verifications
  -- The domain's status before this check, so a change of standing can be told from a repeat.
  ADD COLUMN previous_status text CHECK (previous_status IN ('pending', 'verified', 'failed', 'temporary_failure'));
CREATE INDEX domain_verifications_domain ON domain_verifications (domain_id, checked_at DESC);

-- A check that changes the domain's standing is announced, like an email event (DD-15): verified (from any other
-- status), failed (newly), dns_changed (a verified domain lost its records). Repeats and temporary failures are not.
CREATE FUNCTION fan_out_domain_webhooks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  et text := CASE
    WHEN NEW.result = 'verified' AND NEW.previous_status IS DISTINCT FROM 'verified' THEN 'domain.verified'
    WHEN NEW.result = 'failed' AND NEW.previous_status IS DISTINCT FROM 'failed' THEN 'domain.failed'
    WHEN NEW.result = 'dns_changed' THEN 'domain.dns_changed'
  END;
BEGIN
  IF et IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO flyttmail.webhook_deliveries (organization_id, endpoint_id, event_id, event_type, next_attempt_at)
  SELECT NEW.organization_id, e.id, NEW.id, et, now()
  FROM flyttmail.webhook_endpoints e
  WHERE e.organization_id = NEW.organization_id AND e.enabled AND e.event_types && ARRAY['*', et]
  ON CONFLICT (endpoint_id, event_id) DO NOTHING;
  RETURN NULL;
END
$$;
CREATE TRIGGER domain_verifications_webhooks AFTER INSERT ON domain_verifications FOR EACH ROW EXECUTE FUNCTION fan_out_domain_webhooks();
