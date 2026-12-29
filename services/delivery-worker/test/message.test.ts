// The message as it leaves the worker: headers, the absent Bcc, and both DKIM signatures verified by mailauth.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mailBrand } from '@flyttmail/shared-security';
import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import { dkimVerify } from 'mailauth/lib/dkim/verify.js';
import { buildMessage, returnPath, type ContentDoc } from '../src/message.ts';

const keyPair = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const txtOf = (privateKey: string) => `v=DKIM1; k=rsa; p=${createPublicKey(privateKey).export({ type: 'spki', format: 'der' }).toString('base64')}`;
const CUSTOMER = keyPair();
const PLATFORM = keyPair();

const doc: ContentDoc = {
  version: 1,
  from: { name: 'Acme', address: 'hello@acme.example' },
  to: [{ address: 'ada@example.org' }],
  cc: [{ name: 'Bob', address: 'bob@example.org' }],
  bcc: [{ address: 'secret@example.org' }],
  reply_to: [{ address: 'support@acme.example' }],
  subject: 'Your order',
  html: '<p>Thanks</p>',
  text: 'Thanks',
  headers: { 'X-Campaign': 'spring' },
  attachments: [{ filename: 'a.txt', content_type: 'text/plain', content_id: null, ref: 'local:o/m/attachment-0' }],
};

async function verify(eml: Buffer, txt: Record<string, string>) {
  const resolver = async (name: string, type: string) => {
    if (type === 'TXT' && txt[name]) return [[txt[name]]];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  };
  const res = await dkimVerify(eml, { resolver });
  return res.results.map((r: { status: { result: string }; signingDomain?: string }) => `${r.status.result}:${r.signingDomain}`);
}

test('headers: id, Feedback-ID, Message-ID on the sending domain; no Bcc header; the attachment', async () => {
  const eml = (await buildMessage({ messageId: 'm-1', organizationId: 'org-1', domain: 'acme.example', doc, attachments: [Buffer.from('hello')], dkim: [], campaignId: null })).toString();
  const head = eml.slice(0, eml.indexOf('\r\n\r\n'));
  // Header names are case-insensitive; nodemailer writes some its own way.
  const header = (name: string) => head.split('\r\n').filter((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`)).map((l) => l.slice(name.length + 1).trim());
  assert.deepEqual(header('X-Flyttmail-Id'), ['m-1']);
  assert.deepEqual(header('Feedback-ID'), ['tx:org-1:flyttmail']);
  assert.deepEqual(header('Message-ID'), ['<m-1@acme.example>']);
  assert.deepEqual(header('X-Campaign'), ['spring']);
  assert.deepEqual(header('Cc'), ['Bob <bob@example.org>']);
  assert.deepEqual(header('Reply-To'), ['support@acme.example']);
  assert.doesNotMatch(eml, /^Bcc:/im);
  assert.doesNotMatch(eml, /secret@example\.org/);
  assert.match(eml, /filename=a\.txt/);
  assert.ok(!/\n(?<!\r\n)/.test(eml.replace(/\r\n/g, '')), 'CRLF line endings only');
  const campaign = (await buildMessage({ messageId: 'm-1', organizationId: 'org-1', domain: 'acme.example', doc, attachments: [Buffer.from('x')], dkim: [], campaignId: 'c-9' })).toString();
  assert.match(campaign, /^Feedback-ID: c-9:org-1:flyttmail\r$/m);
});

test('white label: HEADER_PREFIX names the id header and the Feedback-ID sender; no FlyttMail name in the message', async () => {
  const brand = mailBrand('Acmemail', 'acme.mail');
  const eml = (await buildMessage({ messageId: 'm-1', organizationId: 'org-1', domain: 'acme.example', doc, attachments: [Buffer.from('x')], dkim: [], campaignId: null, brand })).toString();
  const head = eml.slice(0, eml.indexOf('\r\n\r\n'));
  assert.match(head, /^X-Acmemail-Id: m-1\r$/im);
  assert.match(head, /^Feedback-ID: tx:org-1:acme\.mail\r$/m);
  assert.doesNotMatch(eml, /flyttmail/i);
});

test('DKIM: customer first (DMARC alignment), FlyttMail second; both verify, and Feedback-ID is signed', async () => {
  const eml = await buildMessage({
    messageId: 'm-2',
    organizationId: 'org-1',
    domain: 'acme.example',
    doc,
    attachments: [Buffer.from('hello')],
    dkim: [
      { domainName: 'acme.example', keySelector: 'fm1', privateKey: CUSTOMER },
      { domainName: 'mail.flyttmail.test', keySelector: 'fm1', privateKey: PLATFORM },
    ],
    campaignId: null,
  });
  const text = eml.toString();
  assert.deepEqual([...text.matchAll(/^DKIM-Signature:.*?d=([^;]+);/gms)].map((m) => m[1]), ['acme.example', 'mail.flyttmail.test']);
  for (const m of text.matchAll(/^DKIM-Signature:(.*?)(?=\r\n\S)/gms)) assert.match(m[1].replace(/\s+/g, ''), /h=[^;]*feedback-id/i);
  const txt = { 'fm1._domainkey.acme.example': txtOf(CUSTOMER), 'fm1._domainkey.mail.flyttmail.test': txtOf(PLATFORM) };
  assert.deepEqual(await verify(eml, txt), ['pass:acme.example', 'pass:mail.flyttmail.test']);
  // The signatures are real: the wrong customer key in DNS fails that one only.
  assert.deepEqual(await verify(eml, { ...txt, 'fm1._domainkey.acme.example': txtOf(keyPair()) }), ['fail:acme.example', 'pass:mail.flyttmail.test']);
});

test('VERP return path on the bounce subdomain', () => {
  assert.equal(returnPath('m-3', 'bounces', 'acme.example'), 'bounce+m-3@bounces.acme.example');
});
