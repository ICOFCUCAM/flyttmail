// Campaigns: a broadcast fans out to every subscribed, non-suppressed contact in an audience segment.
import type { DB } from '../db.ts';
import type { Config } from '../config.ts';
import { transaction } from '../db.ts';
import { ApiError, now, parseJson } from '../lib/util.ts';
import { contactVars, type ContactRow } from './contacts.ts';
import { insertEmail, prepareEmail, reserveQuota } from './emails.ts';
import { matches, type Condition } from './segments.ts';
import { render } from './templates.ts';
import { unsubscribeUrl } from './tracking.ts';
import { suppressedSet } from './suppressions.ts';

export interface BroadcastRow {
  id: string;
  account_id: string;
  audience_id: string;
  name: string;
  from_addr: string;
  reply_to: string | null;
  subject: string;
  html: string | null;
  text: string | null;
  segment_json: string;
  status: string;
  scheduled_at: string | null;
  total_recipients: number;
  last_error: string | null;
  created_at: string;
  sent_at: string | null;
}

export function publicBroadcast(b: BroadcastRow) {
  return {
    id: b.id,
    name: b.name,
    audience_id: b.audience_id,
    from: b.from_addr,
    reply_to: b.reply_to,
    subject: b.subject,
    segment: parseJson(b.segment_json, []),
    status: b.status,
    scheduled_at: b.scheduled_at,
    total_recipients: b.total_recipients,
    last_error: b.last_error,
    created_at: b.created_at,
    sent_at: b.sent_at,
  };
}

export function getBroadcast(db: DB, accountId: string, id: string): BroadcastRow {
  const row = db.prepare('SELECT * FROM broadcasts WHERE account_id = ? AND id = ?').get(accountId, id) as BroadcastRow | undefined;
  if (!row) throw new ApiError(404, 'not_found', `Broadcast ${id} not found`);
  return row;
}

export function segmentContacts(db: DB, accountId: string, audienceId: string, segment: Condition[]): ContactRow[] {
  const all = db.prepare('SELECT * FROM contacts WHERE audience_id = ? AND unsubscribed = 0 ORDER BY created_at').all(audienceId) as unknown as ContactRow[];
  const inSegment = all.filter((c) => matches(contactVars(c), segment));
  const suppressed = suppressedSet(db, accountId, inSegment.map((c) => c.email));
  return inSegment.filter((c) => !suppressed.has(c.email));
}

function withFooter(html: string, footer: string): string {
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footer}</body>`) : html + footer;
}

/** Expand a due broadcast into individual emails. Runs in the worker. */
export function fanOutBroadcast(db: DB, config: Config, b: BroadcastRow, plan: string): void {
  const contacts = segmentContacts(db, b.account_id, b.audience_id, parseJson<Condition[]>(b.segment_json, []));
  try {
    transaction(db, () => {
      reserveQuota(db, b.account_id, plan, contacts.length);
      for (const c of contacts) {
        const unsub = unsubscribeUrl(config.publicUrl, config.signingSecret, c.id);
        const vars = { ...contactVars(c), unsubscribe_url: unsub };
        const footer = `<p style="font-size:12px;color:#888"><a href="${unsub}">Unsubscribe</a></p>`;
        const html = b.html ? render(b.html, vars, 'html') : null;
        const prepared = prepareEmail(db, config, b.account_id, {
          from: b.from_addr,
          to: c.email,
          reply_to: b.reply_to ?? undefined,
          subject: render(b.subject, vars, 'text'),
          // Add an unsubscribe footer unless the author placed {{ unsubscribe_url }} themselves.
          html: html == null ? undefined : b.html!.includes('unsubscribe_url') ? html : withFooter(html, footer),
          text: b.text ? `${render(b.text, vars, 'text')}\n\nUnsubscribe: ${unsub}` : undefined,
          headers: { 'List-Unsubscribe': `<${unsub}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
          tags: [{ name: 'broadcast', value: b.id }],
        });
        insertEmail(db, b.account_id, prepared, { broadcastId: b.id, contactId: c.id });
      }
      db.prepare("UPDATE broadcasts SET status = 'sent', total_recipients = ?, sent_at = ? WHERE id = ?").run(contacts.length, now(), b.id);
    });
  } catch (err) {
    db.prepare("UPDATE broadcasts SET status = 'failed', last_error = ? WHERE id = ?").run((err as Error).message, b.id);
  }
}
