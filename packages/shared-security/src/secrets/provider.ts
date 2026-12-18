// Secret providers (WP 0.4, decision D-06 as revised by ADR-006).
//
// The database never stores a secret, only a reference to one (architecture spec DD-08, `*_ref` columns). A
// reference names the provider and a path, for example:
//
//   openbao:flyttmail/prod/dkim/acme.example        (managed cloud and private enterprise: OpenBao on Hetzner)
//   local:dkim/acme.example                          (self-hosted installs without OpenBao)
//
// Two capabilities are separate on purpose:
//   - SecretStore   keeps whole secrets (DKIM private keys, webhook signing secrets, provider credentials).
//   - KeyEncryption encrypts data with a named key that never leaves the provider (envelope encryption for data
//                   that must live in the database or object storage, such as customers' SMTP credentials, S-08).

/** A stored secret: string fields, for example `{ private_key: "-----BEGIN…" }`. */
export type SecretValue = Readonly<Record<string, string>>;

export interface SecretStore {
  /** The reference scheme this store serves, e.g. `openbao`. */
  readonly scheme: string;
  get(path: string): Promise<SecretValue>;
  put(path: string, value: SecretValue): Promise<void>;
  delete(path: string): Promise<void>;
}

export interface KeyEncryption {
  readonly scheme: string;
  /** Creates the key if it does not exist. Idempotent. */
  ensureKey(keyName: string): Promise<void>;
  /** Returns a self-describing ciphertext, e.g. `vault:v2:…` or `local:v2:…`. `context` binds it to its use. */
  encrypt(keyName: string, plaintext: Buffer, context: string): Promise<string>;
  decrypt(keyName: string, ciphertext: string, context: string): Promise<Buffer>;
  /** Adds a new key version; new encryptions use it, old ciphertexts stay decryptable. */
  rotate(keyName: string): Promise<void>;
  /** Re-encrypts a ciphertext under the newest key version without exposing the plaintext to the caller. */
  rewrap(keyName: string, ciphertext: string, context: string): Promise<string>;
}

/** Errors never contain secret values, only the reference and a reason. */
export class SecretError extends Error {
  readonly reference: string;
  readonly reason: 'not_found' | 'forbidden' | 'invalid_reference' | 'unavailable' | 'integrity' | 'invalid_value';
  constructor(reason: SecretError['reason'], reference: string, detail?: string) {
    super(`secret ${reference}: ${reason}${detail ? ` (${detail})` : ''}`);
    this.name = 'SecretError';
    this.reason = reason;
    this.reference = reference;
  }
}

const PATH_RE = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*$/i;

export interface SecretReference {
  scheme: string;
  path: string;
}

/** Parses `scheme:path`. Paths are slash-separated segments; `..`, empty segments and leading slashes are refused. */
export function parseReference(reference: string): SecretReference {
  const i = reference.indexOf(':');
  if (i <= 0) throw new SecretError('invalid_reference', reference, 'expected scheme:path');
  const scheme = reference.slice(0, i);
  const path = reference.slice(i + 1);
  if (!/^[a-z][a-z0-9-]*$/.test(scheme)) throw new SecretError('invalid_reference', reference, 'bad scheme');
  if (!PATH_RE.test(path) || path.split('/').some((s) => s === '.' || s === '..') || path.length > 512) {
    throw new SecretError('invalid_reference', reference, 'bad path');
  }
  return { scheme, path };
}

export function validateValue(reference: string, value: SecretValue): void {
  const keys = Object.keys(value);
  if (!keys.length) throw new SecretError('invalid_value', reference, 'no fields');
  for (const k of keys) {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(k) || typeof value[k] !== 'string') throw new SecretError('invalid_value', reference, `field ${k}`);
  }
}

/** Resolves references across the configured stores. */
export class SecretResolver {
  private readonly stores = new Map<string, SecretStore>();
  constructor(stores: SecretStore[]) {
    for (const s of stores) this.stores.set(s.scheme, s);
  }
  private store(reference: string): { store: SecretStore; path: string } {
    const { scheme, path } = parseReference(reference);
    const store = this.stores.get(scheme);
    if (!store) throw new SecretError('invalid_reference', reference, `no provider for ${scheme}`);
    return { store, path };
  }
  get(reference: string): Promise<SecretValue> {
    const { store, path } = this.store(reference);
    return store.get(path);
  }
  /** Reads one field; fails if it is missing. */
  async field(reference: string, name: string): Promise<string> {
    const value = await this.get(reference);
    const v = value[name];
    if (v === undefined) throw new SecretError('not_found', reference, `field ${name}`);
    return v;
  }
  put(reference: string, value: SecretValue): Promise<void> {
    validateValue(reference, value);
    const { store, path } = this.store(reference);
    return store.put(path, value);
  }
  delete(reference: string): Promise<void> {
    const { store, path } = this.store(reference);
    return store.delete(path);
  }
}
