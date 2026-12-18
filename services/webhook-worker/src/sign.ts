// Standard Webhooks signatures (https://www.standardwebhooks.com; contract CD-04): the scheme the Resend SDK's
// webhooks.verify() and the standardwebhooks libraries check, so one signer serves both API surfaces.
import { createHmac, randomBytes } from 'node:crypto';

/** A new signing secret: `whsec_` and 32 random bytes in base64 (the contract's pattern). */
export const newSigningSecret = () => `whsec_${randomBytes(32).toString('base64')}`;

/** The key of a secret: the base64-decoded part after `whsec_`. */
function key(secret: string): Buffer {
  if (!/^whsec_[A-Za-z0-9+/=]+$/.test(secret)) throw new Error('not a whsec_ signing secret');
  return Buffer.from(secret.slice('whsec_'.length), 'base64');
}

/**
 * The `webhook-signature` header: `v1,<base64 HMAC-SHA256>` of `<id>.<timestamp>.<body>` for each secret, space
 * separated (two during a rotation; a match on either is valid).
 */
export function signature(secrets: string[], id: string, timestamp: number, body: string): string {
  return secrets.map((s) => `v1,${createHmac('sha256', key(s)).update(`${id}.${timestamp}.${body}`).digest('base64')}`).join(' ');
}
