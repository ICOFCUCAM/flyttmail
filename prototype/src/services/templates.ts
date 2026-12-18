// Template rendering: {{ var }} is HTML-escaped in HTML bodies, {{{ var }}} is inserted raw,
// {{ var | "fallback" }} supplies a default. Dotted paths ({{ user.name }}) are supported.
import type { DB } from '../db.ts';
import { ApiError, newId, now } from '../lib/util.ts';

export type Vars = Record<string, unknown>;

function lookup(vars: Vars, path: string): unknown {
  let cur: unknown = vars;
  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function escapeHtml(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const TAG = /\{\{(\{)?\s*([\w.]+)\s*(?:\|\s*"([^"]*)"\s*)?(\})?\}\}/g;

export function render(source: string, vars: Vars, mode: 'html' | 'text'): string {
  return source.replace(TAG, (_m, rawOpen: string | undefined, path: string, fallback: string | undefined, rawClose: string | undefined) => {
    const value = lookup(vars, path);
    const str = value == null || value === '' ? (fallback ?? '') : String(value);
    const raw = Boolean(rawOpen && rawClose);
    return mode === 'html' && !raw ? escapeHtml(str) : str;
  });
}

export interface TemplateRow {
  id: string;
  account_id: string;
  name: string;
  subject: string;
  html: string | null;
  text: string | null;
  version: number;
  created_at: string;
  updated_at: string;
}

export function getTemplate(db: DB, accountId: string, idOrName: string): TemplateRow {
  const row = db
    .prepare('SELECT * FROM templates WHERE account_id = ? AND (id = ? OR name = ?)')
    .get(accountId, idOrName, idOrName) as TemplateRow | undefined;
  if (!row) throw new ApiError(404, 'not_found', `Template ${idOrName} not found`);
  return row;
}

export function renderTemplate(
  tpl: { subject: string; html: string | null; text: string | null },
  vars: Vars,
): { subject: string; html: string | null; text: string | null } {
  return {
    subject: render(tpl.subject, vars, 'text'),
    html: tpl.html == null ? null : render(tpl.html, vars, 'html'),
    text: tpl.text == null ? null : render(tpl.text, vars, 'text'),
  };
}

export function createTemplate(db: DB, accountId: string, input: { name: string; subject?: string; html?: string; text?: string }): TemplateRow {
  if (!input.html && !input.text) throw new ApiError(422, 'validation_error', 'A template needs html or text');
  const id = newId('tpl');
  const ts = now();
  try {
    db.prepare('INSERT INTO templates (id, account_id, name, subject, html, text, version, created_at, updated_at) VALUES (?,?,?,?,?,?,1,?,?)')
      .run(id, accountId, input.name, input.subject ?? '', input.html ?? null, input.text ?? null, ts, ts);
  } catch (err) {
    if (String(err).includes('UNIQUE')) throw new ApiError(409, 'conflict', `A template named ${input.name} already exists`);
    throw err;
  }
  db.prepare('INSERT INTO template_versions (id, template_id, version, subject, html, text, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(newId('tpv'), id, 1, input.subject ?? '', input.html ?? null, input.text ?? null, ts);
  return getTemplate(db, accountId, id);
}

/** Every update creates a new immutable version; older versions stay addressable for rollback. */
export function updateTemplate(db: DB, accountId: string, idOrName: string, input: { subject?: string; html?: string; text?: string }): TemplateRow {
  const cur = getTemplate(db, accountId, idOrName);
  const next = {
    subject: input.subject ?? cur.subject,
    html: input.html ?? cur.html,
    text: input.text ?? cur.text,
    version: cur.version + 1,
  };
  const ts = now();
  db.prepare('UPDATE templates SET subject = ?, html = ?, text = ?, version = ?, updated_at = ? WHERE id = ?')
    .run(next.subject, next.html, next.text, next.version, ts, cur.id);
  db.prepare('INSERT INTO template_versions (id, template_id, version, subject, html, text, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(newId('tpv'), cur.id, next.version, next.subject, next.html, next.text, ts);
  return getTemplate(db, accountId, cur.id);
}

export function getTemplateVersion(db: DB, templateId: string, version: number) {
  const row = db.prepare('SELECT * FROM template_versions WHERE template_id = ? AND version = ?').get(templateId, version) as
    | { subject: string; html: string | null; text: string | null; version: number }
    | undefined;
  if (!row) throw new ApiError(404, 'not_found', `Template version ${version} not found`);
  return row;
}
