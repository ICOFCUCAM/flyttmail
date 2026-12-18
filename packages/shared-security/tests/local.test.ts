// Encrypted local store: the shared provider suite plus file-level guarantees.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalSecretStore, SecretError } from '../src/index.ts';
import { providerSuite } from './provider-suite.ts';

const dir = await mkdtemp(join(tmpdir(), 'fm-secrets-'));
after(() => rm(dir, { recursive: true, force: true }));
const k1 = randomBytes(32);
const k2 = randomBytes(32);
const store = (file: string, keys: Record<string, Buffer> = { k1 }, current = 'k1') =>
  new LocalSecretStore({ file, masterKeys: keys, currentKeyId: current });

providerSuite(
  {
    name: 'local',
    setup: async () => ({ provider: store(join(dir, `${randomUUID()}.json`)), prefix: 'test', keyName: 'customer-credentials' }),
  },
  false,
);

test('local: the file holds no plaintext, has mode 0600, and its directory 0700', async () => {
  const file = join(dir, 'sub', 'secrets.json');
  const s = store(file);
  await s.put('dkim/acme.example', { private_key: 'PLAINTEXT-PRIVATE-KEY-MARKER' });
  const raw = await readFile(file, 'utf8');
  assert.doesNotMatch(raw, /PLAINTEXT-PRIVATE-KEY-MARKER/);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(join(dir, 'sub'))).mode & 0o777, 0o700);
});

test('local: a ciphertext moved to another path does not decrypt (path is authenticated)', async () => {
  const file = join(dir, 'swap.json');
  const s = store(file);
  await s.put('a', { v: 'alpha' });
  await s.put('b', { v: 'beta' });
  const data = JSON.parse(await readFile(file, 'utf8'));
  data.secrets.b = data.secrets.a;
  await writeFile(file, JSON.stringify(data));
  await assert.rejects(s.get('b'), (e) => e instanceof SecretError && e.reason === 'integrity');
});

test('local: the wrong master key cannot read the store', async () => {
  const file = join(dir, 'wrong.json');
  await store(file).put('a', { v: 'alpha' });
  await assert.rejects(store(file, { k1: k2 }).get('a'), (e) => e instanceof SecretError && e.reason === 'integrity');
});

test('local: master-key rotation keeps everything readable, then re-encrypts so the old key can be retired', async () => {
  const file = join(dir, 'rotate.json');
  const old = store(file);
  await old.put('a', { v: 'alpha' });
  await old.ensureKey('creds');
  const ct = await old.encrypt('creds', Buffer.from('pw'), 'ctx');
  const both = store(file, { k1, k2 }, 'k2');
  assert.deepEqual(await both.get('a'), { v: 'alpha' });
  assert.equal((await both.decrypt('creds', ct, 'ctx')).toString(), 'pw');
  assert.equal(await both.reencryptAll(), 1);
  const rewrapped = await both.rewrap('creds', ct, 'ctx');
  const onlyNew = store(file, { k2 }, 'k2');
  assert.deepEqual(await onlyNew.get('a'), { v: 'alpha' });
  assert.equal((await onlyNew.decrypt('creds', rewrapped, 'ctx')).toString(), 'pw');
  await assert.rejects(onlyNew.decrypt('creds', ct, 'ctx'), (e) => e instanceof SecretError && e.reason === 'integrity');
});

test('local: concurrent writes from one process are all kept', async () => {
  const s = store(join(dir, 'concurrent.json'));
  await Promise.all(Array.from({ length: 25 }, (_, i) => s.put(`k/${i}`, { v: String(i) })));
  for (let i = 0; i < 25; i++) assert.deepEqual(await s.get(`k/${i}`), { v: String(i) });
});

test('local: master keys must be 32 bytes and the current key must be loaded', () => {
  assert.throws(() => store(join(dir, 'x.json'), { k1: randomBytes(16) }));
  assert.throws(() => store(join(dir, 'x.json'), { k1 }, 'k9'));
});
