// The report parsers (no database), with the prototype's fixtures (prototype/test/mta-feedback.test.ts). The database
// side, end to end from a send, is in apps/api/test/feedback.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { messageIdOf, parseArf, parseDsn, parseVerp } from '../src/reports.ts';
import { arf, dsn, original } from './fixtures.ts';

const ID = '0b9f7c1e-4d2a-4f6b-9c3e-7a1d2e3f4a5b';

test('dsn: Postfix reports, folded headers and base64 parts', () => {
  const d = parseDsn(dsn({ envid: ID, rcpt: 'A@Example.org', action: 'failed', status: '5.1.1', diag: '550 5.1.1 no such user' }));
  assert.equal(d?.envelopeId, ID);
  assert.equal(d?.reportingMta, 'dns; mta1.flyttmail.test');
  assert.deepEqual(d?.recipients[0], { finalRecipient: 'a@example.org', originalRecipient: 'a@example.org', action: 'failed', status: '5.1.1', diagnostic: 'smtp; 550 5.1.1 no such user', remoteMta: 'dns; mx.example.org' });
  assert.equal(parseDsn(dsn({ rcpt: 'a@b.c', action: 'relayed', status: '2.0.0', encoding: 'base64' }))?.recipients[0]!.action, 'relayed');
  assert.equal(parseDsn('Subject: hello\r\n\r\njust a normal message'), undefined);
});

test('verp: bounce+<uuid>@<host>, case-insensitive; anything else is not a FlyttMail return path', () => {
  assert.deepEqual(parseVerp(`bounce+${ID}@bounces.Acme.example`), { messageId: ID, host: 'bounces.acme.example' });
  assert.deepEqual(parseVerp(`BOUNCE+${ID.toUpperCase()}@BOUNCES.ACME.EXAMPLE`.replace('BOUNCE+', 'bounce+')), { messageId: ID, host: 'bounces.acme.example' });
  assert.equal(parseVerp('bounce+em_abc@bounces.acme.example'), undefined, 'a prototype id');
  assert.equal(parseVerp('someone@bounces.acme.example'), undefined);
  assert.equal(parseVerp(`bounce+${ID}x@bounces.acme.example`), undefined);
});

test('arf: report fields and the original; the message from X-Flyttmail-Id, Message-ID or the VERP sender', () => {
  const a = parseArf(arf({ rcpt: 'Fan@Example.org', original: original({ 'X-Flyttmail-Id': ID.toUpperCase(), To: 'fan@example.org' }) }));
  assert.deepEqual([a?.feedbackType, a?.userAgent, a?.originalRcptTo, a?.sourceIp], ['abuse', 'ExampleFBL/1.0', 'fan@example.org', '203.0.113.25']);
  assert.equal(messageIdOf(a!), ID);
  assert.equal(messageIdOf(parseArf(arf({ originalType: 'text/rfc822-headers', original: original({ 'Message-ID': `<${ID}@acme.example>` }) }))!), ID);
  assert.equal(messageIdOf(parseArf(arf({ original: original({ 'Return-Path': `<bounce+${ID}@bounces.acme.example>` }) }))!), ID);
  assert.equal(messageIdOf(parseArf(arf({ original: original({ 'X-Flyttmail-Id': 'em_proto', Subject: 'x' }) }))!), undefined);
  assert.equal(parseArf(dsn({ rcpt: 'a@b.c', action: 'failed', status: '5.1.1' })), undefined, 'a DSN is not a complaint');
  assert.equal(parseArf('Subject: Please confirm your feedback loop\r\n\r\nclick'), undefined);
});

test('arf, white label: the id under the configured header first, FlyttMail\'s still read; other names are not ids', () => {
  const OTHER = '0193f3c1-7a2b-7c4d-8e9f-0a1b2c3d4e5f';
  const names = ['x-acmemail-id', 'x-flyttmail-id'];
  assert.equal(messageIdOf(parseArf(arf({ original: original({ 'X-Acmemail-Id': ID }) }))!, names), ID);
  assert.equal(messageIdOf(parseArf(arf({ original: original({ 'X-Flyttmail-Id': ID }) }))!, names), ID, 'mail sent before the rename');
  assert.equal(messageIdOf(parseArf(arf({ original: original({ 'X-Acmemail-Id': ID, 'X-Flyttmail-Id': OTHER }) }))!, names), ID, 'the configured name wins');
  assert.equal(messageIdOf(parseArf(arf({ original: original({ 'X-Acmemail-Id': ID }) }))!), undefined, 'not read unless configured');
  assert.equal(messageIdOf(parseArf(arf({ original: original({ 'X-Other-Id': ID }) }))!, names), undefined);
});
