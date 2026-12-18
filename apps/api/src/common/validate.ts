import { validationFailed, type FieldProblem } from './errors.ts';

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A JSON object body with only the allowed fields; collects every problem before failing (contract: details). */
export function objectBody(body: unknown, allowed: string[]): Record<string, unknown> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw validationFailed([{ field: '(body)', message: 'must be a JSON object' }]);
  const problems: FieldProblem[] = Object.keys(body)
    .filter((k) => !allowed.includes(k))
    .map((k) => ({ field: k, message: 'is not a known field' }));
  if (problems.length > 0) throw validationFailed(problems);
  return body as Record<string, unknown>;
}

export interface Page {
  limit: number;
  after?: string;
  before?: string;
}

/** limit (1–100, default 20) and after | before (an id), as the contract's list parameters. */
export function pageQuery(query: Record<string, unknown>): Page {
  const problems: FieldProblem[] = [];
  const raw = query.limit;
  const limit = raw === undefined ? 20 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) problems.push({ field: 'limit', message: 'must be a whole number from 1 to 100' });
  for (const k of ['after', 'before'] as const) {
    if (query[k] !== undefined && (typeof query[k] !== 'string' || !UUID.test(query[k] as string))) problems.push({ field: k, message: 'must be an id' });
  }
  if (query.after !== undefined && query.before !== undefined) problems.push({ field: 'before', message: 'cannot be combined with after' });
  if (problems.length > 0) throw validationFailed(problems);
  return { limit, after: query.after as string | undefined, before: query.before as string | undefined };
}
