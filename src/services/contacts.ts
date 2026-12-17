import type { DB } from '../db.ts';
import { ApiError, newId, now, parseAddress, parseJson } from '../lib/util.ts';
import { startAutomations } from './automations.ts';

export interface ContactRow {
  id: string;
  account_id: string;
  audience_id: string;
  email: string;
  first_name: string | null;
  last_name: string | null;
  data_json: string;
  unsubscribed: number;
  created_at: string;
  updated_at: string;
}

export function publicContact(c: ContactRow) {
  return {
    id: c.id,
    audience_id: c.audience_id,
    email: c.email,
    first_name: c.first_name,
    last_name: c.last_name,
    data: parseJson(c.data_json, {}),
    unsubscribed: Boolean(c.unsubscribed),
    created_at: c.created_at,
    updated_at: c.updated_at,
  };
}

/** The shape used for segmentation and template variables. */
export function contactVars(c: ContactRow): Record<string, unknown> {
  return { email: c.email, first_name: c.first_name ?? '', last_name: c.last_name ?? '', data: parseJson(c.data_json, {}) };
}

export function getAudience(db: DB, accountId: string, id: string) {
  const row = db.prepare('SELECT * FROM audiences WHERE account_id = ? AND id = ?').get(accountId, id) as
    | { id: string; name: string; created_at: string }
    | undefined;
  if (!row) throw new ApiError(404, 'not_found', `Audience ${id} not found`);
  return row;
}

export function upsertContact(
  db: DB,
  accountId: string,
  audienceId: string,
  input: { email: string; first_name?: string; last_name?: string; data?: Record<string, unknown>; unsubscribed?: boolean },
): { contact: ContactRow; created: boolean } {
  getAudience(db, accountId, audienceId);
  const email = parseAddress(input.email).address;
  const ts = now();
  const existing = db.prepare('SELECT * FROM contacts WHERE audience_id = ? AND email = ?').get(audienceId, email) as ContactRow | undefined;
  if (existing) {
    const data = { ...parseJson<Record<string, unknown>>(existing.data_json, {}), ...(input.data ?? {}) };
    db.prepare('UPDATE contacts SET first_name = ?, last_name = ?, data_json = ?, unsubscribed = ?, updated_at = ? WHERE id = ?').run(
      input.first_name ?? existing.first_name,
      input.last_name ?? existing.last_name,
      JSON.stringify(data),
      input.unsubscribed === undefined ? existing.unsubscribed : input.unsubscribed ? 1 : 0,
      ts,
      existing.id,
    );
    return { contact: db.prepare('SELECT * FROM contacts WHERE id = ?').get(existing.id) as unknown as ContactRow, created: false };
  }
  const id = newId('ct');
  db.prepare(
    'INSERT INTO contacts (id, account_id, audience_id, email, first_name, last_name, data_json, unsubscribed, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
  ).run(id, accountId, audienceId, email, input.first_name ?? null, input.last_name ?? null, JSON.stringify(input.data ?? {}), input.unsubscribed ? 1 : 0, ts, ts);
  const contact = db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as unknown as ContactRow;
  startAutomations(db, accountId, 'contact.created', audienceId, contact.email, contactVars(contact));
  return { contact, created: true };
}
