// Bounce and complaint ingestion on the new stack (WP 1.5), ported from prototype/test/mta-feedback.test.ts: a send
// goes through the API and the delivery worker; the MTA's reports about it (delivery status notifications, ARF
// complaints) are posted to the inbound worker's endpoint as the MTA's pipe posts them; the customer then sees the
// result through the API, checked against the contract.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { LocalContentStore } from '@flyttmail/content-store';
import { deliverMessage, type AttemptResult, type DeliveryDeps, type Envelope, type Transport } from '@flyttmail/delivery-worker';
import { feedbackServer } from '@flyttmail/inbound-worker';
import { arf, dsn, original } from '@flyttmail/inbound-worker/testing';
import { dayHealth, utcDay } from '@flyttmail/warmup';
import { skip, startApi, type Api } from './helpers.ts';

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const TOKEN = randomBytes(24).toString('base64url');
const FBL = 'fbl@mta1.flyttmail.test';

/** The own MTA as the worker sees it: accepts every recipient (Postfix still has to deliver), or drops after the body. */
function mta(answer: 'accept' | 'uncertain' = 'accept') {
  const t: Transport = {
    name: 'smtp',
    async send(_raw, env: Envelope): Promise<AttemptResult> {
      if (answer === 'uncertain') return { outcome: 'uncertain', stage: 'final_reply', response: 'Connection closed', code: 'ECONNECTION' };
      return { outcome: 'answered', stage: 'final_reply', recipients: env.to.map((email) => ({ email, outcome: 'accepted', response: '250 2.0.0 queued' })), response: '250 2.0.0 queued', code: '250', providerMessageId: 'q1' };
    },
  };
  return t;
}

describe('FlyttMail bounce and complaint ingestion (WP 1.5)', { skip }, () => {
  let api: Api;
  let server: Server;
  let base: string;
  before(async () => {
    api = await startApi();
    server = feedbackServer({ pool: api.harness.service, token: TOKEN, maxBytes: 64 * 1024, log: () => {} });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(async () => {
    await new Promise((r) => server?.close(r));
    await api?.close();
  });

  const sql = (text: string, params: unknown[] = []) => api.harness.service.query(text, params);
  const deps = (t: Transport): DeliveryDeps => ({ pool: api.harness.service, store: new LocalContentStore(api.contentDir), secrets: { field: async () => KEY }, transports: [t], random: () => 0.5 });

  /** An organization with a verified domain, and a message sent through the worker to the own MTA. */
  async function sent(to: string[] = ['user@example.org'], o?: { id: string; token: string }, transport = mta()) {
    if (!o) {
      o = await api.org();
      await sql(
        `INSERT INTO flyttmail.domains (organization_id, domain_name, verification_status, dkim_selector, dkim_public_key, dkim_private_key_ref, verified_at)
         VALUES ($1, 'acme.example', 'verified', 'fm1', 'MIIB-test', 'secret://test/dkim', now())`,
        [o.id],
      );
    }
    const r = await api.call('POST', '/v1/emails', { token: o.token, body: { from: 'hello@acme.example', to, subject: 'Hi', text: 'Hi' } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const id = r.body.id as string;
    await deliverMessage(deps(transport), { organization_id: o.id, message_id: id });
    return { o, id, verp: `bounce+${id}@bounces.acme.example` };
  }
  async function post(rcpt: string | null, raw: string, opts: { token?: string; type?: string } = {}) {
    const q = rcpt === null ? '' : `?rcpt=${encodeURIComponent(rcpt)}`;
    const res = await fetch(`${base}/feedback/mta/${opts.token ?? TOKEN}${q}`, { method: 'POST', headers: { 'content-type': opts.type ?? 'message/rfc822' }, body: raw });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  }
  const status = async (id: string) => (await sql('SELECT message_status FROM flyttmail.messages WHERE id = $1', [id])).rows[0].message_status as string;
  const recipients = async (id: string) => (await sql('SELECT email, status FROM flyttmail.recipients WHERE message_id = $1 ORDER BY email', [id])).rows.map((r) => `${r.email}:${r.status}`);
  const events = async (id: string, type: string) => (await sql('SELECT recipient_id, data FROM flyttmail.email_events WHERE message_id = $1 AND type = $2 ORDER BY occurred_at', [id, type])).rows;
  const suppressions = async (orgId: string) => (await sql('SELECT email, reason, stream FROM flyttmail.suppressions WHERE organization_id = $1 ORDER BY email', [orgId])).rows.map((r) => `${r.email}:${r.reason}:${r.stream ?? '*'}`);
  /** What the customer sees: status and timeline, both checked against the contract. */
  async function seen(o: { token: string }, id: string) {
    const got = await api.call('GET', `/v1/emails/${id}`, { token: o.token });
    api.conforms('getEmail', 200, got.body);
    const timeline = await api.call('GET', `/v1/emails/${id}/events`, { token: o.token });
    api.conforms('listEmailEvents', 200, timeline.body);
    return { status: got.body.status as string, recipients: got.body.recipients as { email: string; status: string }[], events: timeline.body.data as { type: string; recipient: string | null; data: Record<string, unknown> }[] };
  }

  // --- The endpoint ---------------------------------------------------------------------------------------------

  test('endpoint: wrong token 404, wrong type 415, no rcpt or body 400, too large 413, health; short tokens refused', async () => {
    const raw = dsn({ rcpt: 'user@example.org', action: 'relayed', status: '2.0.0' });
    assert.equal((await post('x@y.z', raw, { token: 'wrong' })).status, 404);
    assert.equal((await post('x@y.z', raw, { token: TOKEN + 'x' })).status, 404);
    assert.equal((await post('x@y.z', raw, { type: 'text/plain' })).status, 415);
    assert.equal((await post(null, raw)).status, 400);
    assert.equal((await post('x@y.z', '')).status, 400);
    assert.equal((await post('x@y.z', 'x'.repeat(70 * 1024))).status, 413);
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.throws(() => feedbackServer({ pool: api.harness.service, token: 'short' }), /at least 32/);
  });

  test('endpoint: a database outage is 503, so the MTA keeps the report and retries', async () => {
    const broken = feedbackServer({ pool: { connect: async () => { throw new Error('connection refused'); } } as never, token: TOKEN, log: () => {} });
    await new Promise<void>((r) => broken.listen(0, '127.0.0.1', r));
    try {
      const res = await fetch(`http://127.0.0.1:${(broken.address() as AddressInfo).port}/feedback/mta/${TOKEN}?rcpt=${encodeURIComponent(`bounce+${randomUUID()}@bounces.acme.example`)}`, {
        method: 'POST',
        headers: { 'content-type': 'message/rfc822' },
        body: dsn({ rcpt: 'a@b.c', action: 'failed', status: '5.1.1' }),
      });
      assert.equal(res.status, 503);
    } finally {
      await new Promise((r) => broken.close(r));
    }
  });

  // --- Delivery status notifications ------------------------------------------------------------------------------

  test('dsn: relayed → delivered, once, even if the MTA posts it twice; a later asynchronous bounce wins', async () => {
    const s = await sent();
    assert.equal(await status(s.id), 'sent');
    const raw = dsn({ envid: s.id, rcpt: 'user@example.org', action: 'relayed', status: '2.0.0', diag: '250 2.0.0 OK' });
    assert.deepEqual((await post(s.verp, raw)).body, { outcome: 'processed', events: 1 });
    assert.deepEqual((await post(s.verp, raw)).body, { outcome: 'processed', events: 0 });
    let v = await seen(s.o, s.id);
    assert.equal(v.status, 'delivered');
    assert.deepEqual(v.recipients.map((r) => r.status), ['delivered']);
    assert.equal(v.events.filter((e) => e.type === 'email.delivered').length, 1);
    const d = v.events.find((e) => e.type === 'email.delivered')!;
    assert.equal(d.recipient, 'user@example.org');
    assert.deepEqual([d.data.provider, d.data.status, d.data.remote_mta], ['mta', '2.0.0', 'dns; mx.example.org']);
    // The remote server accepted, then bounced asynchronously.
    assert.equal((await post(s.verp, dsn({ rcpt: 'user@example.org', action: 'failed', status: '5.2.1', diag: 'mailbox disabled' }))).body.events, 1);
    v = await seen(s.o, s.id);
    assert.equal(v.status, 'bounced');
    assert.deepEqual(await suppressions(s.o.id), ['user@example.org:hard_bounce:*']);
    // The raw report is kept for audit.
    assert.equal((await sql("SELECT count(*)::int AS n FROM flyttmail.provider_events WHERE message_id = $1 AND provider = 'own_mta' AND event_type = 'dsn'", [s.id])).rows[0].n, 3);
  });

  test('dsn: the MTA posting one report 20 times at once records it once (the message row is locked)', async () => {
    const s = await sent(['a@example.org', 'b@example.org']);
    const raw = dsn({ envid: s.id, rcpt: 'a@example.org', action: 'relayed', status: '2.0.0', extra: [{ rcpt: 'b@example.org', action: 'failed', status: '5.1.1' }] });
    const all = await Promise.all(Array.from({ length: 20 }, () => post(s.verp, raw)));
    assert.equal(all.reduce((n, r) => n + r.body.events, 0), 2);
    assert.equal((await events(s.id, 'delivered')).length, 1);
    assert.equal((await events(s.id, 'bounced')).length, 1);
  });

  test('dsn: a report waits for the message row (applied one at a time with the worker and other reports)', async () => {
    const s = await sent();
    const hold = await api.harness.service.connect();
    try {
      await hold.query('BEGIN');
      // The lock an ordinary UPDATE of the message takes (the worker's), which foreign-key checks do not wait for.
      await hold.query('SELECT 1 FROM flyttmail.messages WHERE id = $1 FOR NO KEY UPDATE', [s.id]);
      let done = false;
      // A delay report changes no message state: only the lock taken first can make it wait.
      const p = post(s.verp, dsn({ rcpt: 'user@example.org', action: 'delayed', status: '4.4.1' })).then((r) => ((done = true), r));
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(done, false, 'the report must wait for the lock');
      await hold.query('COMMIT');
      assert.equal((await p).body.events, 1);
    } finally {
      await hold.query('ROLLBACK').catch(() => {});
      hold.release();
    }
  });

  test('dsn: a 5.x.x failure is a hard bounce: suppressed for every stream, and the next send to it is suppressed', async () => {
    const s = await sent(['gone@example.org']);
    const res = await post(s.verp, dsn({ envid: s.id, rcpt: 'gone@example.org', action: 'failed', status: '5.1.1', diag: '550 5.1.1 user unknown' }));
    assert.deepEqual(res.body, { outcome: 'processed', events: 1 });
    assert.equal((await events(s.id, 'bounced'))[0].data.type, 'hard');
    assert.equal(await status(s.id), 'bounced');
    assert.deepEqual(await suppressions(s.o.id), ['gone@example.org:hard_bounce:*']);
    const again = await sent(['gone@example.org'], s.o);
    assert.equal(await status(again.id), 'suppressed');
  });

  test('dsn: delayed is a soft event (the message stays sent, no retry row); a 4.x.x expiry is a soft bounce, not suppressed', async () => {
    const s = await sent(['slow@example.org']);
    await post(s.verp, dsn({ rcpt: 'slow@example.org', action: 'delayed', status: '4.4.1', diag: 'connection timed out' }));
    let v = await seen(s.o, s.id);
    assert.equal(v.status, 'sent', 'a deferred message without a retry row could be claimed again (DD-12)');
    assert.deepEqual(v.recipients.map((r) => r.status), ['sent']);
    assert.ok(v.events.some((e) => e.type === 'email.delivery_delayed' && e.data.provider === 'mta'));
    assert.equal((await sql("SELECT count(*)::int AS n FROM flyttmail.retry_jobs WHERE ref_id = $1 AND kind = 'delivery'", [s.id])).rows[0].n, 0);
    await post(s.verp, dsn({ rcpt: 'slow@example.org', action: 'failed', status: '4.4.1', diag: 'expired in queue' }));
    assert.equal((await events(s.id, 'bounced'))[0].data.type, 'soft');
    assert.equal(await status(s.id), 'bounced');
    assert.deepEqual(await suppressions(s.o.id), []);
  });

  test('dsn: several recipients in one report; delivered to one is delivered, the rest stay as reported', async () => {
    const s = await sent(['a@example.org', 'b@example.org', 'c@example.org']);
    const raw = dsn({ envid: s.id, rcpt: 'a@example.org', action: 'relayed', status: '2.0.0', extra: [{ rcpt: 'b@example.org', action: 'failed', status: '5.1.1' }] });
    assert.deepEqual((await post(s.verp, raw)).body, { outcome: 'processed', events: 2 });
    assert.deepEqual(await recipients(s.id), ['a@example.org:delivered', 'b@example.org:bounced', 'c@example.org:sent']);
    assert.equal(await status(s.id), 'delivered');
    assert.deepEqual(await suppressions(s.o.id), ['b@example.org:hard_bounce:*']);
  });

  test('dsn: every recipient bounced → bounced; one still out → stays sent', async () => {
    const s = await sent(['a@example.org', 'b@example.org']);
    await post(s.verp, dsn({ rcpt: 'a@example.org', action: 'failed', status: '5.1.1' }));
    assert.equal(await status(s.id), 'sent');
    await post(s.verp, dsn({ rcpt: 'b@example.org', action: 'failed', status: '5.7.1' }));
    assert.equal(await status(s.id), 'bounced');
  });

  test('dsn: forged or unrelated reports change nothing', async () => {
    const s = await sent();
    const bad = (rcpt: string) => dsn({ rcpt, action: 'failed', status: '5.1.1' });
    assert.equal((await post(`bounce+${s.id}@bounces.other.example`, bad('user@example.org'))).body.reason, 'domain mismatch');
    assert.equal((await post(`bounce+${s.id}@acme.example`, bad('user@example.org'))).body.reason, 'domain mismatch', 'not the return-path subdomain');
    assert.equal((await post(`bounce+${randomUUID()}@bounces.acme.example`, bad('user@example.org'))).body.reason, 'unknown email');
    assert.equal((await post('bounce+em_proto@bounces.acme.example', bad('user@example.org'))).body.reason, 'not a FlyttMail return path');
    assert.equal((await post(s.verp, dsn({ envid: randomUUID(), rcpt: 'user@example.org', action: 'failed', status: '5.1.1' }))).body.reason, 'envelope id mismatch');
    assert.equal((await post(s.verp, 'Subject: out of office\r\n\r\nI am away')).body.reason, 'not a delivery status notification');
    // A report about an address the message never went to: processed, nothing recorded.
    assert.deepEqual((await post(s.verp, bad('victim@example.org'))).body, { outcome: 'processed', events: 0 });
    assert.equal(await status(s.id), 'sent');
    assert.deepEqual(await suppressions(s.o.id), []);
  });

  test('dsn: reports about a message not yet sent change nothing', async () => {
    const o = await api.org();
    await sql(
      `INSERT INTO flyttmail.domains (organization_id, domain_name, verification_status, dkim_selector, dkim_public_key, dkim_private_key_ref, verified_at)
       VALUES ($1, 'acme.example', 'verified', 'fm1', 'MIIB-test', 'secret://test/dkim', now())`,
      [o.id],
    );
    const r = await api.call('POST', '/v1/emails', { token: o.token, body: { from: 'hello@acme.example', to: 'user@example.org', subject: 'Hi', text: 'Hi' } });
    const id = r.body.id as string;
    assert.deepEqual((await post(`bounce+${id}@bounces.acme.example`, dsn({ rcpt: 'user@example.org', action: 'relayed', status: '2.0.0' }))).body, { outcome: 'processed', events: 0 });
    assert.equal(await status(id), 'accepted');
    assert.deepEqual(await recipients(id), ['user@example.org:pending']);
  });

  test('dsn: reconciles delivery_uncertain: a report about the message is the evidence that it went out', async () => {
    const s = await sent(['a@example.org', 'b@example.org'], undefined, mta('uncertain'));
    assert.equal(await status(s.id), 'delivery_uncertain');
    await post(s.verp, dsn({ envid: s.id, rcpt: 'a@example.org', action: 'delayed', status: '4.4.1' }));
    assert.deepEqual(await recipients(s.id), ['a@example.org:sent', 'b@example.org:pending']);
    assert.equal(await status(s.id), 'delivery_uncertain', 'b is still unknown');
    await post(s.verp, dsn({ envid: s.id, rcpt: 'b@example.org', action: 'relayed', status: '2.0.0' }));
    const v = await seen(s.o, s.id);
    assert.equal(v.status, 'delivered');
    assert.ok((await sql('SELECT sent_at FROM flyttmail.messages WHERE id = $1', [s.id])).rows[0].sent_at);
  });

  test('dsn: delayed reports on an uncertain message → sent once every recipient is accounted for', async () => {
    const s = await sent(['a@example.org'], undefined, mta('uncertain'));
    await post(s.verp, dsn({ rcpt: 'a@example.org', action: 'delayed', status: '4.4.1' }));
    assert.equal(await status(s.id), 'sent');
  });

  // --- Complaints (ARF) ----------------------------------------------------------------------------------------------

  test('arf: Yahoo-style report with Original-Rcpt-To → complained and suppressed, once; a later delivery report keeps it', async () => {
    const s = await sent(['fan@example.org', 'other@example.org']);
    const raw = arf({ rcpt: 'fan@example.org', original: original({ 'X-Flyttmail-Id': s.id, To: 'fan@example.org', Subject: 'Hi' }) });
    assert.deepEqual((await post(FBL, raw)).body, { outcome: 'processed', events: 1 });
    assert.deepEqual((await post(FBL, raw)).body, { outcome: 'processed', events: 0 });
    const v = await seen(s.o, s.id);
    assert.equal(v.status, 'complained');
    const c = v.events.filter((e) => e.type === 'email.complained');
    assert.equal(c.length, 1);
    assert.deepEqual([c[0]!.recipient, c[0]!.data.feedback_type, c[0]!.data.source_ip], ['fan@example.org', 'abuse', '203.0.113.25']);
    assert.deepEqual(await suppressions(s.o.id), ['fan@example.org:complaint:*']);
    await post(s.verp, dsn({ rcpt: 'fan@example.org', action: 'relayed', status: '2.0.0', extra: [{ rcpt: 'other@example.org', action: 'relayed', status: '2.0.0' }] }));
    assert.deepEqual(await recipients(s.id), ['fan@example.org:complained', 'other@example.org:delivered']);
    assert.equal(await status(s.id), 'complained');
  });

  test('arf: Microsoft-style redacted headers, found by Message-ID; a single recipient is attributed', async () => {
    const s = await sent(['fan@example.org']);
    const raw = arf({ originalType: 'text/rfc822-headers', original: original({ 'Message-ID': `<${s.id}@acme.example>`, To: '<redacted>' }) });
    assert.deepEqual((await post(FBL, raw)).body, { outcome: 'processed', events: 1 });
    assert.deepEqual(await suppressions(s.o.id), ['fan@example.org:complaint:*']);
    assert.deepEqual(await recipients(s.id), ['fan@example.org:complained']);
  });

  test('arf: a redacted multi-recipient report counts, but suppresses nobody', async () => {
    const s = await sent(['a@example.org', 'b@example.org']);
    const raw = arf({ original: original({ 'X-Flyttmail-Id': s.id, To: 'redacted@redacted.invalid' }) });
    assert.deepEqual((await post(FBL, raw)).body, { outcome: 'processed', events: 1 });
    assert.deepEqual((await post(FBL, raw)).body, { outcome: 'processed', events: 0 });
    const v = await seen(s.o, s.id);
    const c = v.events.find((e) => e.type === 'email.complained')!;
    assert.equal(c.recipient, null);
    assert.equal(c.data.recipient_unknown, true);
    assert.equal(v.status, 'complained');
    assert.deepEqual(await recipients(s.id), ['a@example.org:sent', 'b@example.org:sent']);
    assert.deepEqual(await suppressions(s.o.id), []);
  });

  test('arf: not-spam, unknown and unsent messages, missing ids and strangers are ignored; other mail to fbl@ is "ignored"', async () => {
    const s = await sent(['a@example.org', 'b@example.org']);
    const h = original({ 'X-Flyttmail-Id': s.id });
    assert.equal((await post(FBL, arf({ type: 'not-spam', rcpt: 'a@example.org', original: h }))).body.reason, 'feedback type not-spam');
    assert.equal((await post(FBL, arf({ rcpt: 'a@example.org', original: original({ 'X-Flyttmail-Id': randomUUID() }) }))).body.reason, 'unknown email');
    assert.equal((await post(FBL, arf({ original: original({ Subject: 'no ids' }) }))).body.reason, 'no FlyttMail email in the report');
    const queued = await api.call('POST', '/v1/emails', { token: s.o.token, body: { from: 'hello@acme.example', to: 'a@example.org', subject: 'Hi', text: 'Hi' } });
    assert.match((await post(FBL, arf({ rcpt: 'a@example.org', original: original({ 'X-Flyttmail-Id': queued.body.id }) }))).body.reason, /^email not sent/);
    // A report naming someone the message did not go to suppresses nobody (and, with two recipients, is unattributed).
    await post(FBL, arf({ rcpt: 'victim@example.org', original: original({ 'X-Flyttmail-Id': s.id, To: 'victim@example.org' }) }));
    assert.deepEqual(await suppressions(s.o.id), []);
    // Non-ARF mail to fbl@ comes back "ignored", which tells the MTA's pipe to forward it to the ops mailbox.
    assert.equal((await post(FBL, 'Subject: Please confirm your feedback loop\r\n\r\nclick')).body.outcome, 'ignored');
  });

  // --- Effects elsewhere ----------------------------------------------------------------------------------------------

  test('reports count against the IP they went out from (warm-up health) and stay inside their organization', async () => {
    const s = await sent(['a@example.org', 'b@example.org']);
    const pool = `fb-${randomBytes(3).toString('hex')}`;
    await sql('UPDATE flyttmail.messages SET ip_pool = $2 WHERE id = $1', [s.id, pool]);
    await post(s.verp, dsn({ rcpt: 'a@example.org', action: 'failed', status: '5.1.1' }));
    await post(FBL, arf({ rcpt: 'b@example.org', original: original({ 'X-Flyttmail-Id': s.id }) }));
    const h = await dayHealth(api.harness.service, { pool, mailbox_group: 'all', day: utcDay(), step: 1, cap: 100, used: 2, broadcast_used: 0, reason: '' });
    assert.deepEqual([h.hardBounces, h.complaints], [1, 1]);
    // Another organization sees none of it.
    const other = await api.org();
    assert.equal((await api.call('GET', `/v1/emails/${s.id}/events`, { token: other.token })).status, 404);
    assert.equal((await api.harness.app.query('SELECT count(*)::int AS n FROM flyttmail.suppressions')).rows[0].n, 0, 'no tenant set: RLS shows nothing');
  });
});
