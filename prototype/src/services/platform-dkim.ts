// FlyttMail's own DKIM signature, added to every message after the customer's.
//
// The customer's signature (d=<their domain>) is the one DMARC aligns with. The second one
// (d=<FlyttMail sending domain>) lets FlyttMail register one domain where providers key on the
// DKIM domain: Yahoo's Complaint Feedback Loop, and Gmail Postmaster Tools, which then shows
// Feedback-ID statistics for all customers' mail.
//
// The private key is a secret: it comes from a file (PLATFORM_DKIM_PRIVATE_KEY_FILE, preferred)
// or an env var set from OpenBao / DEPLOYPRO's encrypted env (PLATFORM_DKIM_PRIVATE_KEY), and is
// never logged, printed or returned by the API. Error messages never include it.
import { createPrivateKey, createPublicKey, generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

export interface PlatformDkim {
  domain: string;
  selector: string;
  privateKey: string;
}

const FQDN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}$/;
const SELECTOR = /^[a-z0-9]([a-z0-9-]{0,62})$/;
export const MIN_RSA_BITS = 2048;

/** Read and check the platform key from the environment; undefined when PLATFORM_DKIM_DOMAIN is unset. */
export function loadPlatformDkim(env: NodeJS.ProcessEnv): PlatformDkim | undefined {
  const domain = env.PLATFORM_DKIM_DOMAIN?.trim().toLowerCase();
  if (!domain) {
    if (env.PLATFORM_DKIM_PRIVATE_KEY || env.PLATFORM_DKIM_PRIVATE_KEY_FILE) throw new Error('PLATFORM_DKIM_DOMAIN is required with a platform DKIM key');
    return undefined;
  }
  if (!FQDN.test(domain)) throw new Error('PLATFORM_DKIM_DOMAIN must be a lower-case domain name');
  const selector = env.PLATFORM_DKIM_SELECTOR?.trim().toLowerCase() ?? '';
  if (!SELECTOR.test(selector)) throw new Error('PLATFORM_DKIM_SELECTOR must be set (letters, digits, hyphens), e.g. fm1');
  let pem: string;
  if (env.PLATFORM_DKIM_PRIVATE_KEY_FILE) {
    try {
      pem = readFileSync(env.PLATFORM_DKIM_PRIVATE_KEY_FILE, 'utf8');
    } catch {
      throw new Error('PLATFORM_DKIM_PRIVATE_KEY_FILE cannot be read');
    }
  } else if (env.PLATFORM_DKIM_PRIVATE_KEY) {
    pem = env.PLATFORM_DKIM_PRIVATE_KEY.replace(/\\n/g, '\n');
  } else {
    throw new Error('Set PLATFORM_DKIM_PRIVATE_KEY_FILE (or PLATFORM_DKIM_PRIVATE_KEY) with PLATFORM_DKIM_DOMAIN');
  }
  let key;
  try {
    key = createPrivateKey(pem);
  } catch {
    throw new Error('The platform DKIM private key is not a valid PEM private key');
  }
  if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
    throw new Error(`The platform DKIM key must be RSA with at least ${MIN_RSA_BITS} bits`);
  }
  return { domain, selector, privateKey: key.export({ type: 'pkcs8', format: 'pem' }).toString() };
}

/** The TXT record to publish: <selector>._domainkey.<domain> → "v=DKIM1; k=rsa; p=…". */
export function platformDkimRecord(p: Pick<PlatformDkim, 'domain' | 'selector' | 'privateKey'>): { type: 'TXT'; name: string; value: string } {
  const spki = createPublicKey(p.privateKey).export({ type: 'spki', format: 'der' }).toString('base64');
  return { type: 'TXT', name: `${p.selector}._domainkey.${p.domain}`, value: `v=DKIM1; k=rsa; p=${spki}` };
}

/** Generate a 2048-bit key into `file` (mode 0600, refuses to overwrite) and return its DNS record. */
export function generatePlatformDkim(domain: string, selector: string, file: string) {
  if (!FQDN.test(domain)) throw new Error('domain must be a lower-case domain name');
  if (!SELECTOR.test(selector)) throw new Error('selector must be letters, digits and hyphens');
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: MIN_RSA_BITS });
  const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  writeFileSync(file, pem, { mode: 0o600, flag: 'wx' });
  return platformDkimRecord({ domain, selector, privateKey: pem });
}
