import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';

export function now(): string {
  return new Date().toISOString();
}

/** Prefixed, URL-safe random id, e.g. em_3k9x... */
export function newId(prefix: string): string {
  return `${prefix}_${randomBytes(12).toString('base64url')}`;
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function hmac(secret: string, value: string): string {
  return createHmac('sha256', secret).update(value).digest('hex');
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

export function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (value == null) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export class ApiError extends Error {
  statusCode: number;
  code: string;
  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
  }
}

const EMAIL_RE = /^[^\s@<>()",;:]+@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const DOMAIN_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

export interface Address {
  name?: string;
  address: string;
}

/** Parse "Name <user@example.com>" or "user@example.com". */
export function parseAddress(input: string): Address {
  const trimmed = input.trim();
  const m = trimmed.match(/^(.*)<([^<>]+)>$/);
  const name = m ? m[1].trim().replace(/^"|"$/g, '') : undefined;
  const address = (m ? m[2] : trimmed).trim().toLowerCase();
  if (!EMAIL_RE.test(address)) throw new ApiError(422, 'invalid_address', `Invalid email address: ${input}`);
  return name ? { name, address } : { address };
}

export function formatAddress(a: Address): string {
  return a.name ? `"${a.name.replace(/"/g, '')}" <${a.address}>` : a.address;
}

export function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase();
}

export function isValidDomain(name: string): boolean {
  return DOMAIN_RE.test(name);
}

export function toArray(v: string | string[] | undefined | null): string[] {
  if (v == null) return [];
  return Array.isArray(v) ? v : [v];
}

export function monthStart(d = new Date()): string {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1)).toISOString().slice(0, 10);
}

export function today(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}
