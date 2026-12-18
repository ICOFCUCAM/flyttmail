import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey } from 'node:crypto';
import { buildRecords, checkRecord, judge, newDkimKey, normalizeDomain, type DnsRecord, type DnsResolver } from '../src/index.ts';

const SETTINGS = { spfInclude: 'include:_spf.mail.flyttmail.com', bounceMxHost: 'mta1.mail.flyttmail.com' };
const err = (code: string) => Object.assign(new Error(code), { code });

/** A resolver answering from a table; a name maps to TXT strings (chunked as given), MX rows, or an error code. */
function fake(txt: Record<string, string[][] | string>, mx: Record<string, { exchange: string; priority: number }[] | string> = {}): DnsResolver {
  return {
    async resolveTxt(n) {
      const v = txt[n];
      if (v === undefined) throw err('ENOTFOUND');
      if (typeof v === 'string') throw err(v);
      return v;
    },
    async resolveMx(n) {
      const v = mx[n];
      if (v === undefined) throw err('ENODATA');
      if (typeof v === 'string') throw err(v);
      return v;
    },
  };
}

test('domain names: normalized, IDNs to punycode, reserved and malformed names refused', () => {
  for (const [raw, want] of [
    ['Acme.Example', 'acme.example'],
    ['acme.example.', 'acme.example'],
    ['  mail.acme.co.uk ', 'mail.acme.co.uk'],
    ['bücher.example', 'xn--bcher-kva.example'],
    ['a-b.example', 'a-b.example'],
  ] as const)
    assert.equal(normalizeDomain(raw), want, raw);
  for (const bad of ['', 'acme', 'localhost', 'mail.localhost', 'printer.local', 'db.internal', 'x.test', 'x.invalid', '1.2.3.4', 'acme..example', '-acme.example', 'acme-.example', 'ac me.example', 'user@acme.example', 'acme.example/x', `${'a'.repeat(64)}.example`, `${'a.'.repeat(127)}example`, 42, null])
    assert.equal(normalizeDomain(bad), undefined, String(bad));
});

test('records: DKIM key and selector, SPF and bounce MX on the return-path subdomain, optional DMARC', () => {
  const k = newDkimKey(new Date('2026-12-18T00:00:00Z'));
  assert.match(k.selector, /^fm202612[0-9a-f]{4}$/);
  assert.equal(createPublicKey(k.publicKeyPem).asymmetricKeyDetails?.modulusLength, 2048);
  const r = buildRecords(SETTINGS, 'acme.example', k.selector, k.publicKeyPem, 'bounces');
  assert.deepEqual(r.map((x) => [x.purpose, x.type, x.name, x.required]), [
    ['dkim', 'TXT', `${k.selector}._domainkey.acme.example`, true],
    ['spf', 'TXT', 'bounces.acme.example', true],
    ['return_path', 'MX', 'bounces.acme.example', true],
    ['dmarc', 'TXT', '_dmarc.acme.example', false],
  ]);
  assert.match(r[0]!.value, /^v=DKIM1; k=rsa; p=MIIB[A-Za-z0-9+/=]+$/);
  assert.equal(r[1]!.value, 'v=spf1 include:_spf.mail.flyttmail.com ~all');
  assert.deepEqual([r[2]!.value, r[2]!.priority], ['mta1.mail.flyttmail.com', 10]);
  assert.ok(r.every((x) => x.status === 'pending'));
});

test('checks: what counts as published, missing, or unknown (DNS did not answer)', async () => {
  const [dkim, spf, mx, dmarc] = buildRecords(SETTINGS, 'acme.example', 'fm1', '-----BEGIN PUBLIC KEY-----\nMIIBabc+/=\n-----END PUBLIC KEY-----', 'bounces') as [DnsRecord, DnsRecord, DnsRecord, DnsRecord];
  const at = (r: DnsRecord, v: string[][] | string) => checkRecord(fake({ [r.name]: v }), r);
  // DKIM: chunks joined, tags in any order and spacing, extra tags; another key, two keys, or a non-RSA key are not it.
  assert.equal(await at(dkim, [['v=DKIM1; k=rsa; ', 'p=MIIBabc+/=']]), 'found');
  assert.equal(await at(dkim, [['p = MIIB abc+/= ; t=s; v=DKIM1']]), 'found');
  assert.equal(await at(dkim, [['v=DKIM1; k=rsa; p=MIIBxyz']]), 'missing');
  assert.equal(await at(dkim, [['v=DKIM1; p=MIIBabc+/='], ['v=DKIM1; p=MIIBabc+/=']]), 'missing');
  assert.equal(await at(dkim, [['v=DKIM1; k=ed25519; p=MIIBabc+/=']]), 'missing');
  // SPF: exactly one record that includes FlyttMail's; other TXT records do not matter.
  assert.equal(await at(spf, [['google-site-verification=x'], ['v=spf1 include:_spf.google.com include:_spf.mail.flyttmail.com -all']]), 'found');
  assert.equal(await at(spf, [['v=spf1 include:_spf.google.com ~all']]), 'missing');
  assert.equal(await at(spf, [['v=spf1 include:_spf.mail.flyttmail.com ~all'], ['v=spf1 a ~all']]), 'missing', 'two SPF records are a permanent error');
  assert.equal(await at(spf, [['v=spf1 include:_spf.mail.flyttmail.com.evil ~all']]), 'missing');
  // DMARC: one record.
  assert.equal(await at(dmarc, [['v=DMARC1; p=reject; rua=mailto:d@acme.example']]), 'found');
  assert.equal(await at(dmarc, [['v=spf1 -all']]), 'missing');
  // MX: the bounce host, with or without the trailing dot, in any case.
  assert.equal(await checkRecord(fake({}, { [mx.name]: [{ exchange: 'MTA1.mail.flyttmail.com.', priority: 20 }] }), mx), 'found');
  assert.equal(await checkRecord(fake({}, { [mx.name]: [{ exchange: 'mx.other.example', priority: 10 }] }), mx), 'missing');
  // No such name or no such record: missing. A resolver that times out or fails: unknown.
  for (const code of ['ENOTFOUND', 'ENODATA']) assert.equal(await at(spf, code), 'missing', code);
  for (const code of ['ETIMEOUT', 'ESERVFAIL', 'ECONNREFUSED', 'EREFUSED']) assert.equal(await at(spf, code), 'unknown', code);
  assert.equal(await checkRecord(fake({}, { [mx.name]: 'ETIMEOUT' }), mx), 'unknown');
});

test('judging a check: verified, failed, dns_changed, and no conclusion when DNS did not answer', () => {
  const recs = buildRecords(SETTINGS, 'acme.example', 'fm1', 'k', 'bounces');
  const all = (o: 'found' | 'missing' | 'unknown') => recs.map((r) => (r.required ? o : 'missing'));
  assert.deepEqual(judge(recs, all('found'), 'pending'), { result: 'verified', status: 'verified' }, 'DMARC is optional');
  assert.deepEqual(judge(recs, all('missing'), 'pending'), { result: 'failed', status: 'failed' });
  assert.deepEqual(judge(recs, all('missing'), 'verified'), { result: 'dns_changed', status: 'failed' });
  assert.deepEqual(judge(recs, ['found', 'unknown', 'found', 'found'], 'verified'), { result: 'temporary_failure', status: 'verified' }, 'a verified domain keeps sending');
  assert.deepEqual(judge(recs, ['found', 'unknown', 'found', 'found'], 'pending'), { result: 'temporary_failure', status: 'temporary_failure' });
  assert.deepEqual(judge(recs, ['missing', 'unknown', 'found', 'found'], 'verified'), { result: 'dns_changed', status: 'failed' }, 'a missing record outweighs an unanswered one');
});
