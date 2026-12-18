// The signer (checked with the standardwebhooks library, as receivers and the Resend SDK check it) and the HTTP
// client's guard against requests into private networks. No database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Webhook } from 'standardwebhooks';
import { isPrivateAddress, newSigningSecret, postJson, signature } from '../src/index.ts';
import { receiver } from './receiver.ts';

const err = (r: { status: number } | { error: string }) => ('error' in r ? r.error : `HTTP ${r.status}`);

test('signature: Standard Webhooks, one entry per secret, each verifiable on its own', () => {
  const a = newSigningSecret();
  const b = newSigningSecret();
  assert.match(a, /^whsec_[A-Za-z0-9+/=]+$/);
  assert.equal(Buffer.from(a.slice(6), 'base64').length, 32);
  const id = '1c2d3e4f-5a6b-4c7d-8e9f-0a1b2c3d4e5f';
  const ts = Math.floor(Date.now() / 1000);
  const body = JSON.stringify({ object: 'event', id, type: 'email.sent' });
  const sig = signature([a, b], id, ts, body);
  assert.match(sig, /^v1,[A-Za-z0-9+/=]+ v1,[A-Za-z0-9+/=]+$/);
  for (const s of [a, b]) assert.deepEqual(new Webhook(s).verify(body, { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sig }), JSON.parse(body));
  assert.throws(() => new Webhook(newSigningSecret()).verify(body, { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sig }));
  assert.throws(() => new Webhook(a).verify(body + ' ', { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': sig }), 'a changed body fails');
  assert.throws(() => signature(['nope'], id, ts, body), /whsec_/);
});

test('private addresses: loopback, RFC 1918, link-local (cloud metadata), CGNAT, ULA, IPv4-mapped, reserved', () => {
  for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '::ffff:10.0.0.1', '::ffff:7f00:1', '::ffff:a9fe:a9fe', '64:ff9b::a00:1', 'not-an-ip'])
    assert.equal(isPrivateAddress(a), true, a);
  for (const a of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700:4700::1111', '2a01:4f8::1', '::ffff:93.184.216.34']) assert.equal(isPrivateAddress(a), false, a);
});

test('postJson: only https, no credentials; a host resolving to any private address is refused before connecting', async () => {
  const r = await receiver();
  try {
    assert.deepEqual(await postJson('http://hooks.test/x', '{}', {}), { error: 'not an https URL' });
    assert.deepEqual(await postJson('https://u:p@hooks.test/x', '{}', {}), { error: 'credentials in the URL' });
    const toLocal = async () => [{ address: '127.0.0.1', family: 4 }];
    const mixed = async () => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
    assert.match(err(await postJson(r.url(), '{}', {}, { resolve: toLocal, ca: r.cert })), /private or reserved/);
    assert.match(err(await postJson(r.url(), '{}', {}, { resolve: mixed, ca: r.cert })), /private or reserved/, 'one private answer is enough to refuse');
    assert.match(err(await postJson('https://[::1]:1/x', '{}', {})), /private or reserved/);
    assert.equal(r.received.length, 0);
    // Allowed for a local receiver: the request goes to the vetted address, with TLS checked against the host name.
    const ok = await postJson(r.url('/in?x=1'), '{"a":1}', { 'content-type': 'application/json' }, { resolve: toLocal, ca: r.cert, allowPrivateNetworks: true });
    assert.deepEqual(ok, { status: 200 });
    assert.deepEqual([r.received[0]!.path, r.received[0]!.body], ['/in?x=1', '{"a":1}']);
    // An untrusted certificate fails; a redirect is a status, not followed; a slow receiver times out.
    assert.ok('error' in (await postJson(r.url(), '{}', {}, { resolve: toLocal, allowPrivateNetworks: true })));
    r.answer = () => ({ status: 302, location: 'https://elsewhere.test/' });
    assert.deepEqual(await postJson(r.url(), '{}', {}, { resolve: toLocal, ca: r.cert, allowPrivateNetworks: true }), { status: 302 });
    r.answer = () => ({ status: 200, delayMs: 2000 });
    assert.deepEqual(await postJson(r.url(), '{}', {}, { resolve: toLocal, ca: r.cert, allowPrivateNetworks: true, timeoutMs: 300 }), { error: 'timeout after 300 ms' });
  } finally {
    await r.close();
  }
});
