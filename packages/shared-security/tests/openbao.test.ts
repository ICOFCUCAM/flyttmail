// OpenBao provider against a real OpenBao server (dev mode, in memory, loopback only).
//
// Set BAO_BIN to the `bao` binary to run these tests. Without it they are skipped and reported as NOT verified.
// The application side logs in with AppRole under a least-privilege policy, as in production; only the test setup
// uses the root token.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { OpenBaoProvider, SecretError } from '../src/index.ts';
import { providerSuite } from './provider-suite.ts';

const BAO_BIN = process.env.BAO_BIN;
const skip = BAO_BIN ? false : 'BAO_BIN not set: OpenBao provider NOT verified';
if (!BAO_BIN) console.log('# SKIP openbao tests: set BAO_BIN to an OpenBao binary. The OpenBao provider is NOT verified in this run.');

const rootToken = randomBytes(16).toString('hex');
let server: ChildProcess | undefined;
let address = '';
let role = { roleId: '', secretId: '' };

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => resolve(port));
    });
  });
}

async function admin(method: string, path: string, body?: unknown): Promise<any> {
  const res = await fetch(`${address}${path}`, {
    method,
    headers: { 'x-vault-token': rootToken, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok && res.status !== 204) throw new Error(`${method} ${path}: HTTP ${res.status} ${await res.text()}`);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

// The application's policy: its own KV subtree and transit encrypt/decrypt/rewrap. Key creation and rotation are
// operator actions in production, but the suite exercises them through the app too, so this test policy grants
// them on one key name only.
const APP_POLICY = `
path "secret/data/flyttmail/test/*"     { capabilities = ["create", "read", "update"] }
path "secret/metadata/flyttmail/test/*" { capabilities = ["delete"] }
path "transit/keys/customer-credentials" { capabilities = ["create", "read", "update"] }
path "transit/keys/customer-credentials/rotate" { capabilities = ["update"] }
path "transit/encrypt/customer-credentials" { capabilities = ["update"] }
path "transit/decrypt/customer-credentials" { capabilities = ["update"] }
path "transit/rewrap/customer-credentials"  { capabilities = ["update"] }
`;

before(async () => {
  if (!BAO_BIN) return;
  const port = await freePort();
  address = `http://127.0.0.1:${port}`;
  server = spawn(BAO_BIN, ['server', '-dev', `-dev-root-token-id=${rootToken}`, `-dev-listen-address=127.0.0.1:${port}`], { stdio: 'ignore' });
  for (let i = 0; ; i++) {
    try {
      const res = await fetch(`${address}/v1/sys/health`);
      if (res.ok) break;
    } catch {}
    if (i > 100) throw new Error('OpenBao did not start');
    await new Promise((r) => setTimeout(r, 100));
  }
  await admin('POST', '/v1/sys/mounts/transit', { type: 'transit' });
  await admin('POST', '/v1/sys/auth/approle', { type: 'approle' });
  await admin('PUT', '/v1/sys/policies/acl/flyttmail-app', { policy: APP_POLICY });
  await admin('POST', '/v1/auth/approle/role/flyttmail-app', { token_policies: ['flyttmail-app'], token_ttl: '20m', secret_id_ttl: '10m' });
  role = {
    roleId: (await admin('GET', '/v1/auth/approle/role/flyttmail-app/role-id')).data.role_id,
    secretId: (await admin('POST', '/v1/auth/approle/role/flyttmail-app/secret-id')).data.secret_id,
  };
});

after(() => {
  server?.kill('SIGTERM');
});

const app = () => new OpenBaoProvider({ address, auth: { method: 'approle', ...role } });

providerSuite(
  {
    name: 'openbao',
    setup: async () => ({ provider: app(), prefix: `flyttmail/test/${randomUUID()}`, keyName: 'customer-credentials' }),
  },
  skip,
);

test('openbao: the app policy denies other paths and other keys', { skip }, async () => {
  const p = app();
  await admin('POST', '/v1/secret/data/flyttmail/prod/dkim/acme.example', { data: { private_key: 'x' } });
  await assert.rejects(p.get('flyttmail/prod/dkim/acme.example'), (e) => e instanceof SecretError && e.reason === 'forbidden');
  await assert.rejects(p.put('other/app/secret', { v: '1' }), (e) => e instanceof SecretError && e.reason === 'forbidden');
  await assert.rejects(p.ensureKey('some-other-key'), (e) => e instanceof SecretError && e.reason === 'forbidden');
});

test('openbao: a revoked token is replaced by logging in again', { skip }, async () => {
  const p = app();
  await p.put('flyttmail/test/relogin', { v: '1' });
  // Revoke every token of the role behind the provider's back.
  const leases = await admin('LIST', '/v1/auth/token/accessors');
  let revoked = 0;
  for (const accessor of leases.data.keys as string[]) {
    const info = await admin('POST', '/v1/auth/token/lookup-accessor', { accessor });
    if ((info.data.policies as string[]).includes('flyttmail-app')) {
      await admin('POST', '/v1/auth/token/revoke-accessor', { accessor });
      revoked++;
    }
  }
  assert.ok(revoked > 0, 'no app token was revoked, so the test would prove nothing');
  assert.deepEqual(await p.get('flyttmail/test/relogin'), { v: '1' });
});

test('openbao: wrong AppRole credentials are forbidden, not retried forever', { skip }, async () => {
  const p = new OpenBaoProvider({ address, auth: { method: 'approle', roleId: role.roleId, secretId: randomUUID() } });
  await assert.rejects(p.get('flyttmail/test/x'), (e) => e instanceof SecretError && e.reason === 'forbidden');
});

test('openbao: an unreachable server is unavailable, within the timeout', async () => {
  const port = await freePort();
  const p = new OpenBaoProvider({ address: `http://127.0.0.1:${port}`, auth: { method: 'token', token: 't' }, timeoutMs: 1000 });
  const started = Date.now();
  await assert.rejects(p.get('a/b'), (e) => e instanceof SecretError && e.reason === 'unavailable');
  assert.ok(Date.now() - started < 2000);
});

test('openbao: plain http is refused except on loopback', () => {
  assert.throws(() => new OpenBaoProvider({ address: 'http://bao.internal:8200', auth: { method: 'token', token: 't' } }), /https/);
  assert.doesNotThrow(() => new OpenBaoProvider({ address: 'https://bao.internal:8200', auth: { method: 'token', token: 't' } }));
});
