import { test } from 'node:test';
import assert from 'node:assert/strict';
import { idHeaderNames, isPlatformHeader, mailBrand, mailBrandFromEnv } from '../src/index.ts';

test('mail brand: FlyttMail names by default; a prefix renames both headers and the Feedback-ID sender', () => {
  assert.deepEqual(mailBrand(), { prefix: 'Flyttmail', idHeader: 'X-Flyttmail-Id', poolHeader: 'X-Flyttmail-Pool', feedbackSender: 'flyttmail' });
  assert.deepEqual(mailBrandFromEnv({}), mailBrand());
  assert.deepEqual(mailBrandFromEnv({ HEADER_PREFIX: 'Acmemail' }), { prefix: 'Acmemail', idHeader: 'X-Acmemail-Id', poolHeader: 'X-Acmemail-Pool', feedbackSender: 'acmemail' });
  assert.equal(mailBrandFromEnv({ HEADER_PREFIX: 'Acmemail', FEEDBACK_ID_SENDER: 'acme.mail' }).feedbackSender, 'acme.mail');
});

test('mail brand: names that would break the headers are refused', () => {
  for (const p of ['', 'Acme-Mail', '9mail', 'Acme Mail', 'Acme:', 'a'.repeat(32), 'Acmé']) assert.throws(() => mailBrand(p), /HEADER_PREFIX/, p);
  for (const s of ['', 'acme:mail', 'acme mail', 'x'.repeat(41)]) assert.throws(() => mailBrand('Acme', s), /FEEDBACK_ID_SENDER/, s);
});

test('mail brand: the id is read under the configured name and FlyttMail\'s; both namespaces are reserved', () => {
  assert.deepEqual(idHeaderNames(mailBrand('Acmemail')), ['x-acmemail-id', 'x-flyttmail-id']);
  assert.deepEqual(idHeaderNames(mailBrand()), ['x-flyttmail-id']);
  const b = mailBrand('Acmemail');
  for (const h of ['X-Acmemail-Pool', 'x-acmemail-id', 'X-ACMEMAIL-Anything', 'X-Flyttmail-Pool', 'x-flyttmail-id']) assert.ok(isPlatformHeader(h, b), h);
  for (const h of ['X-Acme-Pool', 'X-Acmemailer-Id', 'X-Campaign', 'Acmemail-Id']) assert.ok(!isPlatformHeader(h, b), h);
});
