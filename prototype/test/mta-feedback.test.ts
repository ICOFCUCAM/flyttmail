import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup } from './helpers.ts';
import { sign } from '../src/services/tracking.ts';
import { parseDsn, parseVerp } from '../src/services/dsn.ts';
import { relayProvider, type Provider } from '../src/services/providers.ts';

/** Stands in for the own MTA: accepts everything, acceptance is not final (Postfix still has to deliver). */
const mta: Provider = { name: 'smtp', deliver: async (m) => ({ provider: 'smtp', final: false, messageId: 'q1', results: m.envelope.to.map((r) => ({ recipient: r, outcome: 'accepted' as const })) }) };

/** A DSN as Postfix writes it (multipart/report with a message/delivery-status part). */
function dsn(o: { envid?: string; rcpt: string; action: string; status: string; diag?: string; encoding?: 'base64' }) {
  const status = [
    'Reporting-MTA: dns; mta1.flyttmail.test',
    ...(o.envid ? [`Original-Envelope-Id: ${o.envid}`] : []),
    'Arrival-Date: Fri, 18 Dec 2026 12:00:00 +0000 (UTC)',
    '',
    `Final-Recipient: rfc822; ${o.rcpt}`,
    `Original-Recipient: rfc822;${o.rcpt}`,
    `Action: ${o.action}`,
    `Status: ${o.status}`,
    'Remote-MTA: dns; mx.example.org',
    ...(o.diag ? [`Diagnostic-Code: smtp; ${o.diag}`] : []),
    '',
  ].join('\r\n');
  const body = o.encoding === 'base64' ? Buffer.from(status).toString('base64') : status;
  return [
    'From: MAILER-DAEMON@mta1.flyttmail.test (Mail Delivery System)',
    'Subject: Delivery Status Notification',
    'MIME-Version: 1.0',
    'Content-Type: multipart/report; report-type=delivery-status;',
    '\tboundary="ABC123.1797600000/mta1.flyttmail.test"',
    '',
    '--ABC123.1797600000/mta1.flyttmail.test',
    'Content-Type: text/plain; charset=us-ascii',
    '',
    'This is the mail system at host mta1.flyttmail.test.',
    '',
    '--ABC123.1797600000/mta1.flyttmail.test',
    'Content-Type: message/delivery-status',
    ...(o.encoding ? [`Content-Transfer-Encoding: ${o.encoding}`] : []),
    '',
    body,
    '--ABC123.1797600000/mta1.flyttmail.test',
    'Content-Type: text/rfc822-headers',
    '',
    'Subject: hi',
    '--ABC123.1797600000/mta1.flyttmail.test--',
    '',
  ].join('\r\n');
}

async function sent(to: string | string[] = 'user@example.org') {
  const t = await setup({ providers: [mta] });
  await t.verifiedDomain();
  const r = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to, subject: 's', text: 't' });
  await t.work();
  const url = `/feedback/mta/${sign(t.config.signingSecret, 'mta-feedback')}`;
  const post = async (rcpt: string, raw: string, u = url) => {
    const res = await t.app.inject({ method: 'POST', url: `${u}?rcpt=${encodeURIComponent(rcpt)}`, payload: raw, headers: { 'content-type': 'message/rfc822' } });
    return { status: res.statusCode, body: res.body ? res.json() : null };
  };
  const email = async () => (await t.call('GET', `/v1/emails/${r.body.id}`)).body;
  const events = () => t.db.prepare('SELECT type, recipient, data_json FROM email_events WHERE email_id = ? ORDER BY created_at').all(r.body.id) as { type: string; recipient: string; data_json: string }[];
  return { t, id: r.body.id as string, verp: `bounce+${r.body.id}@bounces.acme.test`, post, email, events };
}

test('dsn: parses Postfix reports, folded headers and base64 parts', () => {
  const d = parseDsn(dsn({ envid: 'em_x', rcpt: 'A@Example.org', action: 'failed', status: '5.1.1', diag: '550 5.1.1 no such user' }));
  assert.equal(d?.envelopeId, 'em_x');
  assert.deepEqual(d?.recipients[0], { finalRecipient: 'a@example.org', originalRecipient: 'a@example.org', action: 'failed', status: '5.1.1', diagnostic: 'smtp; 550 5.1.1 no such user', remoteMta: 'dns; mx.example.org' });
  assert.equal(parseDsn(dsn({ rcpt: 'a@b.c', action: 'relayed', status: '2.0.0', encoding: 'base64' }))?.recipients[0].action, 'relayed');
  assert.equal(parseDsn('Subject: hello\r\n\r\njust a normal message'), undefined);
  assert.deepEqual(parseVerp('bounce+em_abc-1@bounces.Acme.test'), { emailId: 'em_abc-1', domain: 'acme.test' });
  assert.equal(parseVerp('someone@bounces.acme.test'), undefined);
});

test('mta feedback: wrong token is 404, missing rcpt is 400', async () => {
  const s = await sent();
  assert.equal((await s.post(s.verp, dsn({ rcpt: 'user@example.org', action: 'relayed', status: '2.0.0' }), '/feedback/mta/nope')).status, 404);
  const res = await s.t.app.inject({ method: 'POST', url: `/feedback/mta/${sign(s.t.config.signingSecret, 'mta-feedback')}`, payload: 'x', headers: { 'content-type': 'message/rfc822' } });
  assert.equal(res.statusCode, 400);
});

test('mta feedback: relayed → delivered, once, even if the MTA sends it twice', async () => {
  const s = await sent();
  const raw = dsn({ envid: s.id, rcpt: 'user@example.org', action: 'relayed', status: '2.0.0', diag: '250 2.0.0 OK' });
  assert.deepEqual((await s.post(s.verp, raw)).body, { outcome: 'processed', events: 1 });
  assert.deepEqual((await s.post(s.verp, raw)).body, { outcome: 'processed', events: 0 });
  assert.equal((await s.email()).status, 'delivered');
  assert.equal(s.events().filter((e) => e.type === 'email.delivered').length, 1);
  // The remote server accepted, then bounced asynchronously: the bounce wins.
  await s.post(s.verp, dsn({ rcpt: 'user@example.org', action: 'failed', status: '5.2.1', diag: 'mailbox disabled' }));
  assert.equal((await s.email()).status, 'bounced');
});

test('mta feedback: 5.x.x failure → hard bounce, suppression, status bounced', async () => {
  const s = await sent('gone@example.org');
  const res = await s.post(s.verp, dsn({ envid: s.id, rcpt: 'gone@example.org', action: 'failed', status: '5.1.1', diag: '550 5.1.1 user unknown' }));
  assert.deepEqual(res.body, { outcome: 'processed', events: 1 });
  const ev = s.events().find((e) => e.type === 'email.bounced');
  assert.equal(JSON.parse(ev!.data_json).type, 'hard');
  assert.equal((await s.email()).status, 'bounced');
  const sup = (await s.t.call('GET', '/v1/suppressions')).body.data;
  assert.equal(sup[0].email, 'gone@example.org');
  assert.equal(sup[0].reason, 'bounce');
});

test('mta feedback: delayed and 4.x.x expiry are soft (no suppression)', async () => {
  const s = await sent('slow@example.org');
  await s.post(s.verp, dsn({ rcpt: 'slow@example.org', action: 'delayed', status: '4.4.1', diag: 'connection timed out' }));
  await s.post(s.verp, dsn({ rcpt: 'slow@example.org', action: 'failed', status: '4.4.1', diag: 'expired in queue' }));
  const types = s.events().map((e) => e.type);
  assert.ok(types.includes('email.delivery_delayed'));
  assert.equal(JSON.parse(s.events().find((e) => e.type === 'email.bounced')!.data_json).type, 'soft');
  assert.equal((await s.t.call('GET', '/v1/suppressions')).body.data.length, 0);
});

test('mta feedback: forged or unrelated reports are ignored', async () => {
  const s = await sent();
  const ok = (rcpt: string) => dsn({ rcpt, action: 'failed', status: '5.1.1' });
  assert.equal((await s.post(`bounce+${s.id}@bounces.other.test`, ok('user@example.org'))).body.reason, 'domain mismatch');
  assert.equal((await s.post('bounce+em_unknown@bounces.acme.test', ok('user@example.org'))).body.reason, 'unknown email');
  assert.equal((await s.post(s.verp, dsn({ envid: 'em_other', rcpt: 'user@example.org', action: 'failed', status: '5.1.1' }))).body.reason, 'envelope id mismatch');
  assert.equal((await s.post(s.verp, 'Subject: out of office\r\n\r\nI am away')).body.reason, 'not a delivery status notification');
  // A report about an address the email was never sent to changes nothing.
  assert.deepEqual((await s.post(s.verp, ok('victim@example.org'))).body, { outcome: 'processed', events: 0 });
  assert.equal((await s.t.call('GET', '/v1/suppressions')).body.data.length, 0);
});

test('admin feedback-url includes the MTA endpoint', async () => {
  const s = await sent();
  const res = await s.t.app.inject({ method: 'GET', url: '/admin/feedback-url', headers: { authorization: 'Bearer admin-secret' } });
  assert.equal(res.json().mta_feedback_url, `https://fm.test/feedback/mta/${sign(s.t.config.signingSecret, 'mta-feedback')}`);
});

test('smtp provider requests DSNs with the email id as ENVID when SMTP_DSN is on', async () => {
  const { SMTPServer } = await import('smtp-server');
  let envelope = '';
  const server = new SMTPServer({
    authOptional: true,
    hideDSN: false, // advertise DSN, as Postfix does
    disabledCommands: ['STARTTLS'],
    onData(stream, session, cb) { envelope = JSON.stringify(session.envelope); stream.resume(); stream.on('end', () => cb()); },
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.server.address() as { port: number }).port;
  try {
    const p = relayProvider('smtp', { host: '127.0.0.1', port, secure: false, dsn: true }, 'test.local');
    const res = await p.deliver({ mail: { from: 'a@acme.test', to: 'b@example.org', subject: 's', text: 't', headers: { 'X-Flyttmail-Id': 'em_123' } }, envelope: { from: 'bounce+em_123@bounces.acme.test', to: ['b@example.org'] } });
    assert.equal(res.results[0].outcome, 'accepted');
    const env = JSON.parse(envelope);
    assert.equal(env.dsn.envid, 'em_123');
    assert.equal(env.dsn.ret, 'HDRS');
    assert.deepEqual(env.rcptTo[0].dsn.notify, ['SUCCESS', 'FAILURE', 'DELAY']);
  } finally {
    server.close();
  }
});

/** An ARF report (RFC 5965) as Yahoo or Microsoft sends it. */
function arf(o: { type?: string; rcpt?: string; original: string; originalType?: string }) {
  return [
    'From: feedback@arf.example.net',
    'To: fbl@mta1.flyttmail.test',
    'Subject: FW: complaint',
    'MIME-Version: 1.0',
    'Content-Type: multipart/report; report-type=feedback-report; boundary="FBL"',
    '',
    '--FBL',
    'Content-Type: text/plain',
    '',
    'This is an email abuse report.',
    '--FBL',
    'Content-Type: message/feedback-report',
    '',
    `Feedback-Type: ${o.type ?? 'abuse'}`,
    'User-Agent: ExampleFBL/1.0',
    'Version: 1',
    ...(o.rcpt ? [`Original-Rcpt-To: ${o.rcpt}`] : []),
    'Source-IP: 203.0.113.25',
    '',
    '--FBL',
    `Content-Type: ${o.originalType ?? 'message/rfc822'}`,
    '',
    o.original,
    '--FBL--',
    '',
  ].join('\r\n');
}
const original = (h: Record<string, string>) => Object.entries(h).map(([k, v]) => `${k}: ${v}`).join('\r\n') + '\r\n\r\nbody';

test('complaint (ARF): Yahoo-style report with Original-Rcpt-To → complained + suppressed, once', async () => {
  const s = await sent('fan@example.org');
  const raw = arf({ rcpt: 'fan@example.org', original: original({ 'X-Flyttmail-Id': s.id, To: 'fan@example.org', Subject: 's' }) });
  assert.deepEqual((await s.post('fbl@mta1.flyttmail.test', raw)).body, { outcome: 'processed', events: 1 });
  assert.deepEqual((await s.post('fbl@mta1.flyttmail.test', raw)).body, { outcome: 'processed', events: 0 });
  const ev = s.events().filter((e) => e.type === 'email.complained');
  assert.equal(ev.length, 1);
  assert.equal(JSON.parse(ev[0].data_json).feedback_type, 'abuse');
  const sup = (await s.t.call('GET', '/v1/suppressions')).body.data;
  assert.deepEqual([sup[0].email, sup[0].reason], ['fan@example.org', 'complaint']);
});

test('complaint (ARF): Microsoft-style redacted headers, found by Message-ID; single recipient is attributed', async () => {
  const s = await sent('fan@example.org');
  const raw = arf({ originalType: 'text/rfc822-headers', original: original({ 'Message-ID': `<${s.id}@acme.test>`, To: '<redacted>' }) });
  assert.deepEqual((await s.post('fbl@mta1.flyttmail.test', raw)).body, { outcome: 'processed', events: 1 });
  assert.equal((await s.t.call('GET', '/v1/suppressions')).body.data[0].email, 'fan@example.org');
});

test('complaint (ARF): redacted multi-recipient email counts, but suppresses nobody', async () => {
  const s = await sent(['a@example.org', 'b@example.org'] as never);
  const raw = arf({ original: original({ 'X-Flyttmail-Id': s.id, To: 'redacted@redacted.invalid' }) });
  assert.deepEqual((await s.post('fbl@mta1.flyttmail.test', raw)).body, { outcome: 'processed', events: 1 });
  const ev = s.events().find((e) => e.type === 'email.complained')!;
  assert.equal(ev.recipient, null);
  assert.equal(JSON.parse(ev.data_json).recipient_unknown, true);
  assert.equal((await s.t.call('GET', '/v1/suppressions')).body.data.length, 0);
});

test('complaint (ARF): not-spam, unknown emails and strangers are ignored', async () => {
  const s = await sent(['a@example.org', 'b@example.org'] as never);
  const h = original({ 'X-Flyttmail-Id': s.id });
  assert.equal((await s.post('fbl@mta1.flyttmail.test', arf({ type: 'not-spam', rcpt: 'a@example.org', original: h }))).body.reason, 'feedback type not-spam');
  assert.equal((await s.post('fbl@mta1.flyttmail.test', arf({ rcpt: 'a@example.org', original: original({ 'X-Flyttmail-Id': 'em_nope' }) }))).body.reason, 'unknown email');
  assert.equal((await s.post('fbl@mta1.flyttmail.test', arf({ original: original({ Subject: 'no ids' }) }))).body.reason, 'no FlyttMail email in the report');
  // A report naming someone the email was not sent to suppresses nobody.
  await s.post('fbl@mta1.flyttmail.test', arf({ rcpt: 'victim@example.org', original: original({ 'X-Flyttmail-Id': s.id, To: 'victim@example.org' }) }));
  assert.equal((await s.t.call('GET', '/v1/suppressions')).body.data.length, 0);
  // Non-ARF mail to fbl@ is "ignored", which tells the MTA's pipe to forward it to the ops mailbox.
  assert.equal((await s.post('fbl@mta1.flyttmail.test', 'Subject: Please confirm your feedback loop\r\n\r\nclick')).body.outcome, 'ignored');
});

test('every message carries a DKIM-signed Feedback-ID; customers cannot set it', async () => {
  const t = await setup();
  await t.verifiedDomain();
  await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'x@example.org', subject: 's', text: 't' });
  await t.work();
  const eml = t.outbox()[0];
  assert.match(eml, new RegExp(`^Feedback-ID: tx:${t.account.id}:flyttmail$`, 'm'));
  const sig = eml.match(/^DKIM-Signature:[\s\S]*?(?=\n\S)/m)![0].replace(/\s+/g, '');
  assert.match(sig, /h=[^;]*Feedback-ID/i);
  const bad = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'x@example.org', subject: 's', text: 't', headers: { 'feedback-id': 'x' } });
  assert.equal(bad.status, 422);
});
