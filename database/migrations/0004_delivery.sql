-- Delivery (WPs 1.5, 1.9): what the outbox relay, scheduler and delivery worker need from the schema.
SET search_path = flyttmail, pg_temp;

-- A message whose body may have reached the server without a final reply is `delivery_uncertain` and is never resent
-- blindly (plan §3.5, architecture spec §4). Its timeline must be able to say so: the contract's
-- `email.delivery_uncertain` event.
ALTER TABLE email_events DROP CONSTRAINT email_events_type_check;
ALTER TABLE email_events ADD CONSTRAINT email_events_type_check CHECK (type IN (
  'accepted', 'queued', 'scheduled', 'sent', 'delivered', 'deferred', 'delivery_uncertain', 'bounced', 'complained',
  'failed', 'suppressed', 'canceled', 'opened', 'clicked', 'unsubscribed'));

-- Retries are durable rows, promoted to the queue when due (the scheduler), so a lost Redis loses no retry.
CREATE INDEX retry_jobs_due ON retry_jobs (run_at) WHERE kind = 'delivery';
CREATE UNIQUE INDEX retry_jobs_one_per_message ON retry_jobs (ref_id) WHERE kind = 'delivery';

-- The scheduler finds messages a worker claimed and never finished (a crash mid-send).
CREATE INDEX messages_sending_since ON messages (updated_at) WHERE message_status = 'sending';
CREATE INDEX delivery_attempts_message_number ON delivery_attempts (message_id, attempt_number);
