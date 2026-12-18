// Segmentation: filter contacts by built-in fields or custom data (data.<key>).
import { ApiError } from '../lib/util.ts';

export interface Condition {
  field: string;
  op: 'eq' | 'neq' | 'contains' | 'exists' | 'not_exists' | 'gt' | 'lt';
  value?: string | number | boolean;
}

const OPS = ['eq', 'neq', 'contains', 'exists', 'not_exists', 'gt', 'lt'];

export function validateConditions(conds: unknown): Condition[] {
  if (conds == null) return [];
  if (!Array.isArray(conds)) throw new ApiError(422, 'validation_error', 'segment must be an array of conditions');
  for (const c of conds) {
    if (!c || typeof c.field !== 'string' || !OPS.includes(c.op)) {
      throw new ApiError(422, 'validation_error', `Each condition needs a field and an op (${OPS.join(', ')})`);
    }
  }
  return conds as Condition[];
}

export function fieldValue(subject: Record<string, unknown>, field: string): unknown {
  let cur: unknown = subject;
  for (const part of field.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

export function matches(subject: Record<string, unknown>, conds: Condition[]): boolean {
  return conds.every((c) => {
    const v = fieldValue(subject, c.field);
    switch (c.op) {
      case 'exists':
        return v !== undefined && v !== null && v !== '';
      case 'not_exists':
        return v === undefined || v === null || v === '';
      case 'eq':
        return String(v) === String(c.value);
      case 'neq':
        return String(v) !== String(c.value);
      case 'contains':
        return typeof v === 'string' && v.toLowerCase().includes(String(c.value).toLowerCase());
      case 'gt':
        return Number(v) > Number(c.value);
      case 'lt':
        return Number(v) < Number(c.value);
    }
  });
}
