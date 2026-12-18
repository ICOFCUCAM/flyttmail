// Template rendering, ported unchanged in behaviour from prototype/src/services/templates.ts:
// {{ var }} is HTML-escaped in HTML bodies, {{{ var }}} is inserted raw, {{ var | "fallback" }} supplies a default,
// and dotted paths ({{ user.name }}) are looked up. Variables in a send are flat (contract), so dotted names are
// looked up as written first.

export type Vars = Record<string, unknown>;

function lookup(vars: Vars, path: string): unknown {
  if (Object.hasOwn(vars, path)) return vars[path];
  let cur: unknown = vars;
  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export const escapeHtml = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const TAG = /\{\{(\{)?\s*([\w.]+)\s*(?:\|\s*"([^"]*)"\s*)?(\})?\}\}/g;

export function render(source: string, vars: Vars, mode: 'html' | 'text'): string {
  return source.replace(TAG, (_m, rawOpen: string | undefined, path: string, fallback: string | undefined, rawClose: string | undefined) => {
    const value = lookup(vars, path);
    const str = value == null || value === '' ? (fallback ?? '') : String(value);
    return mode === 'html' && !(rawOpen && rawClose) ? escapeHtml(str) : str;
  });
}
