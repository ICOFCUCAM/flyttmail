import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createHarness, adminUrl, type Harness } from '@flyttmail/database/testing';
import { LocalSecretStore, mailBrand, SecretResolver } from '@flyttmail/shared-security';
import { CONTRACTS, formatErrors, jsonContent, loadContract, type Contract } from '@flyttmail/api-contracts';
import { createApp } from '../src/app.ts';
import type { ApiConfig } from '../src/config.ts';

/**
 * DNS for the tests: TXT and MX answers per name; a name may instead fail with a resolver error code (ETIMEOUT,
 * ESERVFAIL…). Unknown names answer ENOTFOUND, as a real resolver does.
 */
export class FakeDns {
  txt = new Map<string, string[][]>();
  mx = new Map<string, { exchange: string; priority: number }[]>();
  errors = new Map<string, string>();
  lookups = 0;
  private answer<T>(table: Map<string, T>, name: string): T {
    this.lookups++;
    const code = this.errors.get(name);
    if (code) throw Object.assign(new Error(code), { code });
    const v = table.get(name);
    if (v === undefined) throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    return v;
  }
  resolveTxt = async (name: string) => this.answer(this.txt, name);
  resolveMx = async (name: string) => this.answer(this.mx, name);
  /** Publishes a domain's records as the API lists them (as a customer following the instructions would). */
  publish(records: { type: string; name: string; value: string; priority?: number }[]) {
    for (const r of records) {
      if (r.type === 'MX') this.mx.set(r.name, [{ exchange: r.value, priority: r.priority ?? 10 }]);
      else this.txt.set(r.name, [...(this.txt.get(r.name) ?? []), [r.value]]);
    }
  }
  clear() {
    this.txt.clear();
    this.mx.clear();
    this.errors.clear();
  }
}

/** Without a PostgreSQL superuser URL these tests cannot run; they say so (and CI fails on the skip). */
export const skip = adminUrl ? false : 'DATABASE_ADMIN_URL not set: the API is NOT verified in this run';

export const ADMIN_TOKEN = 'test-admin-token-0123456789abcdef0123';

export interface Api {
  app: NestFastifyApplication;
  harness: Harness;
  contract: Contract;
  /** The local content store's directory (bodies and attachments). */
  contentDir: string;
  /** The secret store the API writes webhook signing secrets to (a throwaway local store). */
  secrets: SecretResolver;
  /** The DNS the API's domain checks see. */
  dns: FakeDns;
  call(method: string, url: string, opts?: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> }): Promise<{ status: number; body: any; headers: Record<string, unknown> }>;
  admin(method: string, url: string, body?: unknown): Promise<{ status: number; body: any; headers: Record<string, unknown> }>;
  /** A new organization on a plan, with its first full-access key. */
  org(plan?: string, name?: string): Promise<{ id: string; token: string; keyId: string }>;
  /** Asserts that a response matches the contract's schema for this operation and status. */
  conforms(operationId: string, status: number, body: unknown): void;
  close(): Promise<void>;
}

export async function startApi(overrides: Partial<ApiConfig> = {}): Promise<Api> {
  const harness = await createHarness({ appPoolSize: 5 });
  const contentDir = await mkdtemp(join(tmpdir(), 'fm-content-'));
  const secretsDir = await mkdtemp(join(tmpdir(), 'fm-secrets-'));
  const dns = new FakeDns();
  const secrets = new SecretResolver([new LocalSecretStore({ file: join(secretsDir, 'secrets.json'), masterKeys: { k1: randomBytes(32) }, currentKeyId: 'k1' })]);
  // The same pools as production: login roles that switch to flyttmail_app / flyttmail_service.
  const config: ApiConfig = {
    port: 0,
    host: '127.0.0.1',
    databaseUrl: harness.urls.app,
    databaseAppRole: 'flyttmail_app',
    serviceDatabaseUrl: harness.urls.service,
    databaseServiceRole: 'flyttmail_service',
    adminToken: ADMIN_TOKEN,
    tokenEnvironment: 'test',
    // Room for the 10 MB attachment limit (base64 grows it by a third); the 413 test sends more.
    bodyLimitBytes: 16 * 1024 * 1024,
    contentDir,
    blockedLinkDomains: ['blocked.example'],
    secrets,
    webhookSecretPrefix: 'local:webhooks',
    dkimSecretPrefix: 'local:dkim',
    brand: mailBrand(),
    dns: { spfInclude: 'include:_spf.mail.flyttmail.test', bounceMxHost: 'mta1.mail.flyttmail.test' },
    resolver: dns,
    ...overrides,
  };
  const app = await createApp(config).catch(async (err) => {
    await harness.close();
    await rm(contentDir, { recursive: true, force: true });
    throw err;
  });
  const contract = await loadContract(CONTRACTS.native);
  const call: Api['call'] = async (method, url, opts = {}) => {
    const headers: Record<string, string> = { ...(opts.headers ?? {}) };
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    let payload: string | undefined = opts.raw;
    if (opts.body !== undefined) payload = JSON.stringify(opts.body);
    if (payload !== undefined && !headers['content-type']) headers['content-type'] = 'application/json';
    const res = await app.inject({ method: method as 'GET', url, headers, payload });
    let body: any = res.body;
    try {
      body = res.json();
    } catch {}
    return { status: res.statusCode, body, headers: res.headers };
  };
  const admin: Api['admin'] = (method, url, body) => call(method, url, { token: ADMIN_TOKEN, body });
  return {
    app,
    harness,
    contract,
    contentDir,
    secrets,
    dns,
    call,
    admin,
    async org(plan = 'business', name = 'Acme') {
      const r = await admin('POST', '/admin/organizations', { name, plan });
      assert.equal(r.status, 201, JSON.stringify(r.body));
      return { id: r.body.organization.id, token: r.body.api_key.token, keyId: r.body.api_key.id };
    },
    conforms(operationId, status, body) {
      const op = contract.operations.find((o) => o.id === operationId);
      assert.ok(op, `no operation ${operationId} in the contract`);
      const res = op.op.responses[String(status)];
      assert.ok(res, `${operationId} documents no ${status} response`);
      const validate = contract.validator(jsonContent(res)!.schema);
      assert.ok(validate(body), `${operationId} ${status} does not match the contract: ${formatErrors(validate)}\n${JSON.stringify(body)}`);
    },
    async close() {
      await app.close();
      await harness.close();
      await rm(contentDir, { recursive: true, force: true });
      await rm(secretsDir, { recursive: true, force: true });
    },
  };
}
