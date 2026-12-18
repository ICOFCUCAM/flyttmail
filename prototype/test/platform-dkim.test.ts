import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, statSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dkimVerify } from 'mailauth/lib/dkim/verify.js';
import { setup } from './helpers.ts';
import { loadConfig } from '../src/config.ts';
import { loadPlatformDkim, platformDkimRecord, generatePlatformDkim } from '../src/services/platform-dkim.ts';

const rsa = (bits: number) => generateKeyPairSync('rsa', { modulusLength: bits }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const PLATFORM_KEY = rsa(2048);
const platform = loadPlatformDkim({ PLATFORM_DKIM_DOMAIN: 'mail.flyttmail.test', PLATFORM_DKIM_SELECTOR: 'fm1', PLATFORM_DKIM_PRIVATE_KEY: PLATFORM_KEY })!;

/** Verify every DKIM signature with mailauth, against the given TXT records only. */
async function verify(eml: string, txt: Record<string, string>) {
  const resolver = async (name: string, type: string) => {
    if (type === 'TXT' && txt[name]) return [[txt[name]]];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  };
  const res = await dkimVerify(Buffer.from(eml), { resolver });
  return res.results.map((r) => `${r.status.result}:${r.signingDomain}:${r.selector}`);
}

async function sendOne(opts: { domain?: string; platformDkim?: typeof platform; unverified?: boolean }) {
  const t = await setup({ config: { platformDkim: opts.platformDkim, allowUnverifiedDomains: Boolean(opts.unverified) } });
  const txt: Record<string, string> = {};
  if (opts.domain) {
    const d = await t.verifiedDomain(opts.domain);
    for (const r of d.records) if (r.purpose === 'dkim') txt[r.name] = r.value;
  }
  if (opts.platformDkim) {
    const rec = platformDkimRecord(opts.platformDkim);
    txt[rec.name] = rec.value;
  }
  const from = opts.domain ? `hello@${opts.domain}` : 'hello@nodomain.test';
  const r = await t.call('POST', '/v1/emails', { from, to: 'x@example.org', subject: 'Two signatures', html: '<p>hi</p>', text: 'hi' });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await t.work();
  return { t, eml: t.outbox()[0], txt };
}

test('both signatures: customer first (DMARC), FlyttMail second; both verify', async () => {
  const { eml, txt } = await sendOne({ domain: 'acme.test', platformDkim: platform });
  const sigs = [...eml.matchAll(/^DKIM-Signature:.*?d=([^;]+);/gms)].map((m) => m[1]);
  assert.deepEqual(sigs, ['acme.test', 'mail.flyttmail.test']);
  const results = await verify(eml, txt);
  assert.equal(results.length, 2);
  assert.ok(results.every((r) => r.startsWith('pass:')), results.join(', '));
  assert.ok(results.some((r) => r === 'pass:mail.flyttmail.test:fm1'));
  // The signatures are real: with the wrong platform key in DNS, only that one fails.
  const wrong = platformDkimRecord({ ...platform, privateKey: rsa(2048) });
  const bad = await verify(eml, { ...txt, [wrong.name]: wrong.value });
  assert.deepEqual(bad.map((r) => r.split(':')[0]).sort(), ['fail', 'pass']);
});

test('off by default: only the customer signature', async () => {
  const { eml } = await sendOne({ domain: 'acme.test' });
  assert.equal([...eml.matchAll(/^DKIM-Signature:/gm)].length, 1);
});

test('no customer domain (development): FlyttMail signature only', async () => {
  const { eml, txt } = await sendOne({ platformDkim: platform, unverified: true });
  assert.deepEqual(await verify(eml, txt), ['pass:mail.flyttmail.test:fm1']);
});

test('customer domain is the FlyttMail domain: signed once', async () => {
  const { eml } = await sendOne({ domain: 'mail.flyttmail.test', platformDkim: platform });
  assert.equal([...eml.matchAll(/^DKIM-Signature:/gm)].length, 1);
});

test('config: platform key is checked, and errors never contain key material', () => {
  const base = { PLATFORM_DKIM_DOMAIN: 'mail.flyttmail.test', PLATFORM_DKIM_SELECTOR: 'fm1' };
  const cases: [Record<string, string>, RegExp][] = [
    [{ ...base }, /PLATFORM_DKIM_PRIVATE_KEY_FILE/],
    [{ ...base, PLATFORM_DKIM_SELECTOR: '' , PLATFORM_DKIM_PRIVATE_KEY: PLATFORM_KEY }, /PLATFORM_DKIM_SELECTOR/],
    [{ ...base, PLATFORM_DKIM_DOMAIN: 'Not A Domain', PLATFORM_DKIM_PRIVATE_KEY: PLATFORM_KEY }, /PLATFORM_DKIM_DOMAIN/],
    [{ ...base, PLATFORM_DKIM_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----' }, /not a valid PEM/],
    [{ ...base, PLATFORM_DKIM_PRIVATE_KEY: rsa(1024) }, /at least 2048 bits/],
    [{ ...base, PLATFORM_DKIM_PRIVATE_KEY_FILE: '/nonexistent/key.pem' }, /cannot be read/],
    [{ PLATFORM_DKIM_PRIVATE_KEY: PLATFORM_KEY }, /PLATFORM_DKIM_DOMAIN is required/],
  ];
  for (const [env, re] of cases) {
    assert.throws(() => loadConfig(env), (e: Error) => re.test(e.message) && !e.message.includes('PRIVATE KEY-----') && !e.message.includes(PLATFORM_KEY.slice(40, 80)));
  }
  // Escaped newlines (as some secret stores keep them) are accepted.
  assert.equal(loadConfig({ ...base, PLATFORM_DKIM_PRIVATE_KEY: PLATFORM_KEY.replace(/\n/g, '\\n') }).platformDkim?.selector, 'fm1');
  assert.equal(loadConfig({}).platformDkim, undefined);
});

test('keygen writes a 0600 key file, refuses to overwrite, and its record matches; admin shows only the public record', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'fm-dkim-'));
  const file = join(dir, 'platform.pem');
  const rec = generatePlatformDkim('mail.flyttmail.test', 'fm1', file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => generatePlatformDkim('mail.flyttmail.test', 'fm1', file), /EEXIST/);
  const loaded = loadPlatformDkim({ PLATFORM_DKIM_DOMAIN: 'mail.flyttmail.test', PLATFORM_DKIM_SELECTOR: 'fm1', PLATFORM_DKIM_PRIVATE_KEY_FILE: file })!;
  assert.deepEqual(platformDkimRecord(loaded), rec);
  assert.equal(rec.name, 'fm1._domainkey.mail.flyttmail.test');

  const t = await setup({ config: { platformDkim: loaded } });
  const res = await t.app.inject({ method: 'GET', url: '/admin/platform-dkim', headers: { authorization: 'Bearer admin-secret' } });
  assert.deepEqual(res.json(), { enabled: true, domain: 'mail.flyttmail.test', selector: 'fm1', dns: rec });
  assert.ok(!res.body.includes('PRIVATE'));
  assert.ok(!res.body.includes(readFileSync(file, 'utf8').split('\n')[1]));
});
