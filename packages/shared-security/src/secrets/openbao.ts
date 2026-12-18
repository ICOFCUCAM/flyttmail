// OpenBao secret provider (ADR-006, D-06): KV v2 for secrets, transit for envelope encryption.
//
// Runs against OpenBao's HTTP API with `fetch`; no client library. Authentication is AppRole in production (a
// role id plus a secret id delivered by DEPLOYPRO, never stored in the repository or the database) or a token for
// development. Tokens are renewed by logging in again shortly before they expire, and once more on a 403.
//
// TLS: production talks to OpenBao over https on the private network. A private CA is trusted through
// NODE_EXTRA_CA_CERTS; certificate checks are never disabled.
import { SecretError, type KeyEncryption, type SecretStore, type SecretValue } from './provider.ts';

export type OpenBaoAuth =
  | { method: 'token'; token: string }
  | { method: 'approle'; roleId: string; secretId: string; mount?: string };

export interface OpenBaoOptions {
  /** e.g. `https://bao.internal:8200` */
  address: string;
  auth: OpenBaoAuth;
  /** KV v2 mount, default `secret`. */
  kvMount?: string;
  /** Transit mount, default `transit`. */
  transitMount?: string;
  /** Per-request timeout, default 5 s. */
  timeoutMs?: number;
  /** For tests. */
  fetchImpl?: typeof fetch;
}

interface Session {
  token: string;
  /** ms since epoch; Infinity for static tokens. */
  expiresAt: number;
}

export class OpenBaoProvider implements SecretStore, KeyEncryption {
  readonly scheme = 'openbao';
  private readonly address: string;
  private readonly auth: OpenBaoAuth;
  private readonly kv: string;
  private readonly transit: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private session: Session | null = null;
  private loggingIn: Promise<Session> | null = null;

  constructor(options: OpenBaoOptions) {
    const url = new URL(options.address);
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) {
      throw new Error('OpenBao must be reached over https except on loopback');
    }
    this.address = url.origin;
    this.auth = options.auth;
    this.kv = options.kvMount ?? 'secret';
    this.transit = options.transitMount ?? 'transit';
    this.timeoutMs = options.timeoutMs ?? 5000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  // ---- SecretStore (KV v2) ----------------------------------------------------------------------------------

  async get(path: string): Promise<SecretValue> {
    const ref = `openbao:${path}`;
    const res = await this.call('GET', `/v1/${this.kv}/data/${encodePath(path)}`, undefined, ref);
    const data = res?.data?.data;
    if (!data || typeof data !== 'object') throw new SecretError('not_found', ref);
    return data as SecretValue;
  }

  async put(path: string, value: SecretValue): Promise<void> {
    await this.call('POST', `/v1/${this.kv}/data/${encodePath(path)}`, { data: value }, `openbao:${path}`);
  }

  /** Removes every version and the metadata, so the secret cannot be restored from OpenBao. */
  async delete(path: string): Promise<void> {
    const ref = `openbao:${path}`;
    await this.get(path); // 404 → not_found, as the local store does
    await this.call('DELETE', `/v1/${this.kv}/metadata/${encodePath(path)}`, undefined, ref);
  }

  // ---- KeyEncryption (transit) ------------------------------------------------------------------------------

  async ensureKey(keyName: string): Promise<void> {
    const ref = checkKeyName(keyName);
    try {
      await this.call('GET', `/v1/${this.transit}/keys/${keyName}`, undefined, ref);
    } catch (err) {
      if (!(err instanceof SecretError) || err.reason !== 'not_found') throw err;
      // `derived` makes the context part of the key derivation, so a ciphertext only decrypts with its context.
      await this.call('POST', `/v1/${this.transit}/keys/${keyName}`, { type: 'aes256-gcm96', derived: true, exportable: false }, ref);
    }
  }

  async encrypt(keyName: string, plaintext: Buffer, context: string): Promise<string> {
    const ref = checkKeyName(keyName);
    const res = await this.call('POST', `/v1/${this.transit}/encrypt/${keyName}`, { plaintext: plaintext.toString('base64'), context: b64(context) }, ref);
    return res.data.ciphertext as string;
  }

  async decrypt(keyName: string, ciphertext: string, context: string): Promise<Buffer> {
    const ref = checkKeyName(keyName);
    if (!/^vault:v\d+:[A-Za-z0-9+/=]+$/.test(ciphertext)) throw new SecretError('integrity', ref, 'malformed ciphertext');
    const res = await this.call('POST', `/v1/${this.transit}/decrypt/${keyName}`, { ciphertext, context: b64(context) }, ref, true);
    return Buffer.from(res.data.plaintext as string, 'base64');
  }

  async rotate(keyName: string): Promise<void> {
    await this.call('POST', `/v1/${this.transit}/keys/${keyName}/rotate`, {}, checkKeyName(keyName));
  }

  async rewrap(keyName: string, ciphertext: string, context: string): Promise<string> {
    const ref = checkKeyName(keyName);
    const res = await this.call('POST', `/v1/${this.transit}/rewrap/${keyName}`, { ciphertext, context: b64(context) }, ref, true);
    return res.data.ciphertext as string;
  }

  // ---- HTTP -------------------------------------------------------------------------------------------------

  private async call(method: string, path: string, body: unknown, ref: string, cryptoOp = false, retried = false): Promise<any> {
    const session = await this.currentSession(ref);
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.address}${path}`, {
        method,
        headers: { 'x-vault-token': session.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new SecretError('unavailable', ref, (err as Error).name);
    }
    if (res.status === 403 && this.auth.method === 'approle' && !retried) {
      // The token may have been revoked or expired early: log in once more, then give up.
      this.session = null;
      return this.call(method, path, body, ref, cryptoOp, true);
    }
    if (res.status === 204) return null;
    const text = await res.text();
    if (res.ok) return text ? JSON.parse(text) : null;
    // Error bodies are not passed on: only the status, so nothing sensitive can reach logs.
    if (res.status === 404) throw new SecretError('not_found', ref);
    if (res.status === 403) throw new SecretError('forbidden', ref);
    if (res.status === 400 && cryptoOp) throw new SecretError('integrity', ref, 'decryption refused');
    throw new SecretError('unavailable', ref, `HTTP ${res.status}`);
  }

  private async currentSession(ref: string): Promise<Session> {
    if (this.auth.method === 'token') return (this.session ??= { token: this.auth.token, expiresAt: Infinity });
    if (this.session && Date.now() < this.session.expiresAt) return this.session;
    this.loggingIn ??= this.login(ref).finally(() => {
      this.loggingIn = null;
    });
    this.session = await this.loggingIn;
    return this.session;
  }

  private async login(ref: string): Promise<Session> {
    const auth = this.auth as Extract<OpenBaoAuth, { method: 'approle' }>;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.address}/v1/auth/${auth.mount ?? 'approle'}/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ role_id: auth.roleId, secret_id: auth.secretId }),
        signal: AbortSignal.timeout(this.timeoutMs),
        redirect: 'error',
      });
    } catch (err) {
      throw new SecretError('unavailable', ref, `login: ${(err as Error).name}`);
    }
    if (!res.ok) throw new SecretError(res.status === 400 || res.status === 403 ? 'forbidden' : 'unavailable', ref, `login: HTTP ${res.status}`);
    const json = (await res.json()) as { auth: { client_token: string; lease_duration: number } };
    // Renew at 80 % of the lease so a request never carries a token about to expire.
    const ttl = json.auth.lease_duration > 0 ? json.auth.lease_duration * 800 : Infinity;
    return { token: json.auth.client_token, expiresAt: Date.now() + ttl };
  }
}

function encodePath(path: string): string {
  return path.split('/').map(encodeURIComponent).join('/');
}

function b64(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64');
}

function checkKeyName(keyName: string): string {
  const ref = `openbao-key:${keyName}`;
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(keyName)) throw new SecretError('invalid_reference', ref, 'bad key name');
  return ref;
}
