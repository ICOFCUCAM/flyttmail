// Delivery events: stored per email and fanned out to subscribed webhooks.
import type { DB } from '../db.ts';
import { newId, now } from '../lib/util.ts';

export const EVENT_TYPES = [
  'email.queued',
  'email.scheduled',
  'email.sent',
  'email.delivered',
  'email.delivery_delayed',
  'email.bounced',
  'email.complained',
  'email.failed',
  'email.suppressed',
  'email.canceled',
  'email.opened',
  'email.clicked',
  'contact.unsubscribed',
] as const;
export type EventType = (typeof EVENT_TYPES)[number];

export function recordEvent(
  db: DB,
  accountId: string,
  emailId: string,
  type: EventType,
  recipient: string | null,
  data: Record<string, unknown> = {},
): void {
  const id = newId('evt');
  const ts = now();
  db.prepare('INSERT INTO email_events (id, account_id, email_id, type, recipient, data_json, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(id, accountId, emailId, type, recipient, JSON.stringify(data), ts);
  enqueueWebhooks(db, accountId, type, { id, type, created_at: ts, data: { email_id: emailId, recipient, ...data } });
}

export function enqueueWebhooks(db: DB, accountId: string, type: string, payload: unknown): void {
  const hooks = db.prepare('SELECT id, events_json FROM webhooks WHERE account_id = ? AND enabled = 1').all(accountId) as {
    id: string;
    events_json: string;
  }[];
  const ts = now();
  const body = JSON.stringify(payload);
  for (const h of hooks) {
    const events = JSON.parse(h.events_json) as string[];
    if (!events.includes(type) && !events.includes('*')) continue;
    db.prepare('INSERT INTO webhook_deliveries (id, webhook_id, event_type, payload, next_attempt_at, created_at) VALUES (?,?,?,?,?,?)')
      .run(newId('whd'), h.id, type, body, ts, ts);
  }
}
