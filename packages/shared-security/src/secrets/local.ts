// Encrypted local secret store, for self-hosted installs without OpenBao (D-06, plan §6.2.2).
//
// One file holds every secret, each sealed separately with AES-256-GCM under a master key. The secret's path is
// bound in as additional authenticated data, so a ciphertext copied to another path fails to decrypt. The master
// key is never in the file: the installer passes it in (from a file with mode 0600, a TPM, or the operator), and
// several master keys can be loaded at once so the store can be re-encrypted under a new one.
//
// The same class offers KeyEncryption: named keys are derived from the master key with HKDF per key version, so a
// rotation only increments a counter, and every earlier version stays derivable for decryption.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { SecretError, type KeyEncryption, type SecretStore, type SecretValue } from './provider.ts';

interface FileFormat {
  format: 'flyttmail-local-secrets';
  version: 1;
  /** path → `<masterKeyId>.<base64(iv | tag | ciphertext)>` */
  secrets: Record<string, string>;
  /** key name → latest version (≥ 1) */
  keys: Record<string, number>;
}

export interface LocalStoreOptions {
  file: string;
  /** Master keys by id; each exactly 32 bytes. */
  masterKeys: Record<string, Buffer>;
  /** Id of the master key used for new writes. */
  currentKeyId: string;
}

const KEY_ID_RE = /^[a-z0-9-]{1,32}$/;

export class LocalSecretStore implements SecretStore, KeyEncryption {
  readonly scheme = 'local';
  private readonly file: string;
  private readonly masterKeys: Map<string, Buffer>;
  private readonly currentKeyId: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: LocalStoreOptions) {
    this.file = options.file;
    this.masterKeys = new Map();
    for (const [id, key] of Object.entries(options.masterKeys)) {
      if (!KEY_ID_RE.test(id)) throw new Error(`invalid master key id ${id}`);
      if (key.length !== 32) throw new Error(`master key ${id} must be 32 bytes`);
      this.masterKeys.set(id, Buffer.from(key));
    }
    if (!this.masterKeys.has(options.currentKeyId)) throw new Error('currentKeyId is not among masterKeys');
    this.currentKeyId = options.currentKeyId;
  }

  // ---- SecretStore ------------------------------------------------------------------------------------------

  async get(path: string): Promise<SecretValue> {
    const data = await this.load();
    const sealed = data.secrets[path];
    if (sealed === undefined) throw new SecretError('not_found', `local:${path}`);
    return JSON.parse(this.open(sealed, `secret\0${path}`, `local:${path}`).toString('utf8')) as SecretValue;
  }

  put(path: string, value: SecretValue): Promise<void> {
    return this.mutate((data) => {
      data.secrets[path] = this.seal(Buffer.from(JSON.stringify(value), 'utf8'), `secret\0${path}`);
    });
  }

  delete(path: string): Promise<void> {
    return this.mutate((data) => {
      if (!(path in data.secrets)) throw new SecretError('not_found', `local:${path}`);
      delete data.secrets[path];
    });
  }

  /** Re-seals every secret under the current master key, so an old master key can then be retired. */
  reencryptAll(): Promise<number> {
    return this.mutate((data) => {
      let n = 0;
      for (const [path, sealed] of Object.entries(data.secrets)) {
        if (sealed.startsWith(`${this.currentKeyId}.`)) continue;
        data.secrets[path] = this.seal(this.open(sealed, `secret\0${path}`, `local:${path}`), `secret\0${path}`);
        n++;
      }
      return n;
    });
  }

  // ---- KeyEncryption ----------------------------------------------------------------------------------------

  ensureKey(keyName: string): Promise<void> {
    checkKeyName(keyName);
    return this.mutate((data) => {
      data.keys[keyName] ??= 1;
    });
  }

  rotate(keyName: string): Promise<void> {
    checkKeyName(keyName);
    return this.mutate((data) => {
      if (!data.keys[keyName]) throw new SecretError('not_found', `local-key:${keyName}`);
      data.keys[keyName] += 1;
    });
  }

  async encrypt(keyName: string, plaintext: Buffer, context: string): Promise<string> {
    const version = await this.latest(keyName);
    const id = this.currentKeyId;
    return `local:v${version}:${id}:${seal(this.dataKey(id, keyName, version), plaintext, aad(keyName, context))}`;
  }

  async decrypt(keyName: string, ciphertext: string, context: string): Promise<Buffer> {
    const ref = `local-key:${keyName}`;
    const m = /^local:v(\d+):([a-z0-9-]{1,32}):([A-Za-z0-9+/=]+)$/.exec(ciphertext);
    if (!m) throw new SecretError('integrity', ref, 'malformed ciphertext');
    const version = Number(m[1]);
    const latest = await this.latest(keyName);
    if (version < 1 || version > latest) throw new SecretError('integrity', ref, 'unknown key version');
    if (!this.masterKeys.has(m[2])) throw new SecretError('integrity', ref, 'unknown master key');
    return open(this.dataKey(m[2], keyName, version), m[3], aad(keyName, context), ref);
  }

  async rewrap(keyName: string, ciphertext: string, context: string): Promise<string> {
    return this.encrypt(keyName, await this.decrypt(keyName, ciphertext, context), context);
  }

  // ---- internals --------------------------------------------------------------------------------------------

  private async latest(keyName: string): Promise<number> {
    checkKeyName(keyName);
    const v = (await this.load()).keys[keyName];
    if (!v) throw new SecretError('not_found', `local-key:${keyName}`);
    return v;
  }

  /** Data keys derive from the master key named in the ciphertext, so a master-key change keeps old data readable. */
  private dataKey(masterKeyId: string, keyName: string, version: number): Buffer {
    const master = this.masterKeys.get(masterKeyId)!;
    return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `flyttmail-local-key\0${keyName}\0${version}`, 32));
  }

  private seal(plaintext: Buffer, associated: string): string {
    return `${this.currentKeyId}.${seal(this.masterKeys.get(this.currentKeyId)!, plaintext, associated)}`;
  }

  private open(sealed: string, associated: string, ref: string): Buffer {
    const dot = sealed.indexOf('.');
    const key = this.masterKeys.get(sealed.slice(0, dot));
    if (dot < 0 || !key) throw new SecretError('integrity', ref, 'unknown master key');
    return open(key, sealed.slice(dot + 1), associated, ref);
  }

  private async load(): Promise<FileFormat> {
    let raw: string;
    try {
      raw = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { format: 'flyttmail-local-secrets', version: 1, secrets: {}, keys: {} };
      throw new SecretError('unavailable', `local:${this.file}`, (err as Error).message);
    }
    const data = JSON.parse(raw) as FileFormat;
    if (data.format !== 'flyttmail-local-secrets' || data.version !== 1) throw new SecretError('integrity', `local:${this.file}`, 'unknown file format');
    return data;
  }

  /** Serialised read-modify-write with an atomic rename; the file is created with mode 0600. */
  private mutate<T>(fn: (data: FileFormat) => T): Promise<Awaited<T>> {
    const run = this.queue.then(async () => {
      const data = await this.load();
      const result = await fn(data);
      await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.file}.${randomBytes(6).toString('hex')}.tmp`;
      await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      await chmod(tmp, 0o600);
      await rename(tmp, this.file);
      return result;
    });
    this.queue = run.catch(() => undefined);
    return run as Promise<Awaited<T>>;
  }
}

function checkKeyName(keyName: string): void {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(keyName)) throw new SecretError('invalid_reference', `local-key:${keyName}`, 'bad key name');
}

function aad(keyName: string, context: string): string {
  return `key\0${keyName}\0${context}`;
}

function seal(key: Buffer, plaintext: Buffer, associated: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(associated, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
}

function open(key: Buffer, b64: string, associated: string, ref: string): Buffer {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 28) throw new SecretError('integrity', ref, 'ciphertext too short');
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
    decipher.setAAD(Buffer.from(associated, 'utf8'));
    decipher.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]);
  } catch {
    throw new SecretError('integrity', ref, 'authentication failed');
  }
}
