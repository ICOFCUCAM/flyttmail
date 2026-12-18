-- 0008: the message log (WP 1.8; contract v1.2). Each delivery attempt keeps every recipient's answer, so the log can
-- show who was accepted, deferred or refused, and why. Indexes for the log's searches and the activity feed.

ALTER TABLE delivery_attempts
  -- [{email, outcome (accepted|deferred|bounced|failed), response}], empty when the provider was not reached.
  ADD COLUMN recipients jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(recipients) = 'array');

-- Search by tag (`tags @> [{"name":…,"value":…}]`), by recipient's events, and the feed newest first.
CREATE INDEX messages_tags ON messages USING gin (tags jsonb_path_ops);
CREATE INDEX email_events_recipient ON email_events (recipient_id) WHERE recipient_id IS NOT NULL;
CREATE INDEX email_events_feed ON email_events (organization_id, occurred_at DESC, id DESC);
