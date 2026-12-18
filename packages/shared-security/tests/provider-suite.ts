// Behaviour every secret provider must show. Run against the local store and against a real OpenBao server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { SecretError, SecretResolver, type KeyEncryption, type SecretStore } from '../src/index.ts';

export interface SuiteTarget {
  name: string;
  /** Called inside each test; returns the provider to use and a writable path prefix. */
  setup(): Promise<{ provider: SecretStore & KeyEncryption; prefix: string; keyName: string }>;
}

function isSecretError(reason: SecretError['reason']) {
  return (err: unknown) => err instanceof SecretError && err.reason === reason;
}

export function providerSuite(target: SuiteTarget, skip: string | false): void {
  const t = (name: string, fn: () => Promise<void>) => test(`${target.name}: ${name}`, { skip }, fn);

  t('stores and reads back a secret through a reference', async () => {
    const { provider, prefix } = await target.setup();
    const resolver = new SecretResolver([provider]);
    const ref = `${provider.scheme}:${prefix}/dkim/acme.example`;
    await resolver.put(ref, { private_key: '-----BEGIN PRIVATE KEY-----\nMIIE…', selector: 'fm1' });
    assert.deepEqual(await resolver.get(ref), { private_key: '-----BEGIN PRIVATE KEY-----\nMIIE…', selector: 'fm1' });
    assert.equal(await resolver.field(ref, 'selector'), 'fm1');
    await assert.rejects(resolver.field(ref, 'missing'), isSecretError('not_found'));
  });

  t('a later put replaces the secret; delete removes it', async () => {
    const { provider, prefix } = await target.setup();
    await provider.put(`${prefix}/webhook/wh1`, { signing_secret: 'whsec_old' });
    await provider.put(`${prefix}/webhook/wh1`, { signing_secret: 'whsec_new' });
    assert.deepEqual(await provider.get(`${prefix}/webhook/wh1`), { signing_secret: 'whsec_new' });
    await provider.delete(`${prefix}/webhook/wh1`);
    await assert.rejects(provider.get(`${prefix}/webhook/wh1`), isSecretError('not_found'));
    await assert.rejects(provider.delete(`${prefix}/webhook/wh1`), isSecretError('not_found'));
  });

  t('a missing secret is not_found, and the error carries no secret value', async () => {
    const { provider, prefix } = await target.setup();
    await provider.put(`${prefix}/a`, { value: 'TOPSECRET-123' });
    const err = await provider.get(`${prefix}/b`).catch((e) => e);
    assert.ok(isSecretError('not_found')(err));
    assert.doesNotMatch(String(err.message), /TOPSECRET/);
  });

  t('envelope encryption round-trips and is bound to its context', async () => {
    const { provider, keyName } = await target.setup();
    await provider.ensureKey(keyName);
    await provider.ensureKey(keyName); // idempotent
    const plaintext = randomBytes(200);
    const ct = await provider.encrypt(keyName, plaintext, 'org:1/provider:smtp');
    assert.doesNotMatch(ct, new RegExp(plaintext.toString('base64').slice(0, 20).replace(/[+/]/g, '.')));
    assert.deepEqual(await provider.decrypt(keyName, ct, 'org:1/provider:smtp'), plaintext);
    // The same ciphertext presented for another tenant must not decrypt.
    await assert.rejects(provider.decrypt(keyName, ct, 'org:2/provider:smtp'), isSecretError('integrity'));
  });

  t('a tampered ciphertext is rejected', async () => {
    const { provider, keyName } = await target.setup();
    await provider.ensureKey(keyName);
    const ct = await provider.encrypt(keyName, Buffer.from('smtp-password'), 'ctx');
    const body = ct.slice(ct.lastIndexOf(':') + 1);
    const flipped = Buffer.from(body, 'base64');
    flipped[flipped.length - 1] ^= 1;
    const tampered = ct.slice(0, ct.lastIndexOf(':') + 1) + flipped.toString('base64');
    await assert.rejects(provider.decrypt(keyName, tampered, 'ctx'), isSecretError('integrity'));
    await assert.rejects(provider.decrypt(keyName, 'garbage', 'ctx'), isSecretError('integrity'));
  });

  t('rotation: new encryptions use the new version, old ciphertexts still decrypt, rewrap upgrades them', async () => {
    const { provider, keyName } = await target.setup();
    await provider.ensureKey(keyName);
    const v1 = await provider.encrypt(keyName, Buffer.from('credential'), 'ctx');
    await provider.rotate(keyName);
    const v2 = await provider.encrypt(keyName, Buffer.from('credential'), 'ctx');
    const version = (ct: string) => Number(/:v(\d+):/.exec(ct)![1]);
    assert.equal(version(v2), version(v1) + 1);
    assert.equal((await provider.decrypt(keyName, v1, 'ctx')).toString(), 'credential');
    const rewrapped = await provider.rewrap(keyName, v1, 'ctx');
    assert.equal(version(rewrapped), version(v2));
    assert.equal((await provider.decrypt(keyName, rewrapped, 'ctx')).toString(), 'credential');
  });

  t('references are validated before any provider is called', async () => {
    const { provider } = await target.setup();
    const resolver = new SecretResolver([provider]);
    for (const bad of [`${provider.scheme}:../etc/passwd`, `${provider.scheme}:a//b`, `${provider.scheme}:/abs`, 'nocolon', `unknown:a/b`]) {
      await assert.rejects(async () => resolver.get(bad), isSecretError('invalid_reference'), bad);
    }
    await assert.rejects(async () => resolver.put(`${provider.scheme}:x/y`, {}), isSecretError('invalid_value'));
  });
}
