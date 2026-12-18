-- 0006: signed webhooks (WP 2.3). Endpoints keep only references to their signing secrets (S-09, DD-08): the current
-- one, and during a rotation the previous one until it expires. Deliveries are created by a trigger in the same
-- transaction as the event they carry, so no committed event is ever missed and none is announced that was rolled
-- back (architecture DD-15); the webhook worker claims them from this table.

ALTER TABLE webhook_endpoints
  ADD COLUMN previous_secret_ref        text,
  ADD COLUMN previous_secret_expires_at timestamptz,
  ADD COLUMN updated_at                 timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT webhook_endpoints_url_https CHECK (url ~ '^https://'),
  ADD CONSTRAINT webhook_endpoints_events CHECK (cardinality(event_types) > 0),
  ADD CONSTRAINT webhook_endpoints_previous CHECK ((previous_secret_ref IS NULL) = (previous_secret_expires_at IS NULL));
CREATE INDEX webhook_endpoints_org ON webhook_endpoints (organization_id, created_at DESC, id DESC);
CREATE TRIGGER webhook_endpoints_touch BEFORE UPDATE ON webhook_endpoints FOR EACH ROW EXECUTE FUNCTION flyttmail.touch_updated_at();

ALTER TABLE webhook_deliveries
  -- The body exactly as first sent: every retry and replay signs and sends the same bytes (the worker builds it on the
  -- first attempt). text, not jsonb: jsonb reorders keys, and the signature covers the bytes.
  ADD COLUMN payload      text,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN updated_at   timestamptz NOT NULL DEFAULT now(),
  ADD CONSTRAINT webhook_deliveries_once UNIQUE (endpoint_id, event_id);
-- Due work, oldest first; the delivery log per endpoint, newest first.
CREATE INDEX webhook_deliveries_due ON webhook_deliveries (next_attempt_at) WHERE status IN ('pending', 'retrying');
CREATE INDEX webhook_deliveries_endpoint ON webhook_deliveries (endpoint_id, created_at DESC, id DESC);
CREATE TRIGGER webhook_deliveries_touch BEFORE UPDATE ON webhook_deliveries FOR EACH ROW EXECUTE FUNCTION flyttmail.touch_updated_at();

-- The contract's webhook event type for a stored event type, or NULL when the type is not announced
-- (accepted, queued: internal steps; unsubscribed: contact.unsubscribed comes with contacts, WP 3.x).
CREATE FUNCTION webhook_event_type(t text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN t = 'deferred' THEN 'email.delivery_delayed'
    WHEN t IN ('scheduled', 'sent', 'delivered', 'delivery_uncertain', 'bounced', 'complained', 'failed', 'suppressed',
               'canceled', 'opened', 'clicked') THEN 'email.' || t
  END
$$;

-- One delivery per enabled endpoint of the event's organization that subscribes to its type (or to '*'). Runs with
-- the inserting role's rights: under RLS (the API) the tenant is the event's organization, so it sees and writes only
-- that organization's rows.
CREATE FUNCTION fan_out_webhooks() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  et text := flyttmail.webhook_event_type(NEW.type);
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
CREATE TRIGGER email_events_webhooks AFTER INSERT ON email_events FOR EACH ROW EXECUTE FUNCTION fan_out_webhooks();
