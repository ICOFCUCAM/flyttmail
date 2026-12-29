// WP 1.3 on PostgreSQL: the send API (single, batch, idempotency, validation, content screening, scheduling,
// reading), against the contract.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { skip, startApi, type Api } from './helpers.ts';
import { parseSendRequest } from '../src/emails/send-request.ts';
import { mailBrand } from '@flyttmail/shared-security';

const HTML = '<p>It works</p>';

describe('FlyttMail send API (WP 1.3)', { skip }, () => {
  let api: Api;
  before(async () => {
    api = await startApi();
    // The free plan's daily quota without its 2 requests per second, so quota tests are not cut short by the rate limit.
    await api.harness.service.query(
      "INSERT INTO flyttmail.plans (id, name, monthly_emails, daily_emails, rate_per_second, features) VALUES ('test_free_fast', 'Free (fast)', 3000, 100, 1000, '{}')",
    );
  });
  after(async () => {
    await api?.close();
  });

  const sql = (text: string, params: unknown[] = []) => api.harness.service.query(text, params);

  /** A sending domain, as the domain module (WP 1.2) will create it. */
  async function domain(orgId: string, name: string, status = 'verified'): Promise<string> {
    const r = await sql(
      `INSERT INTO flyttmail.domains (organization_id, domain_name, verification_status, dkim_selector, dkim_public_key, dkim_private_key_ref, verified_at)
       VALUES ($1, $2, $3, 'fm1', 'MIIB-test', 'secret://test/dkim', CASE WHEN $3 = 'verified' THEN now() END) RETURNING id`,
      [orgId, name, status],
    );
    return r.rows[0].id;
  }

  /** An organization with a verified acme.example. */
  async function sender(plan = 'business') {
    const o = await api.org(plan);
    const domainId = await domain(o.id, 'acme.example');
    return { ...o, domainId };
  }

  const email = (extra: Record<string, unknown> = {}) => ({ from: 'Acme <hello@acme.example>', to: 'Ada@Example.com', subject: 'Hello', html: HTML, ...extra });
  const send = (token: string, body: unknown, headers: Record<string, string> = {}) => api.call('POST', '/v1/emails', { token, body, headers });
  const count = async (table: string, orgId: string) => Number((await sql(`SELECT count(*) FROM flyttmail.${table} WHERE organization_id = $1`, [orgId])).rows[0].count);

  test('send: 202 accepted after commit, with message, recipients, event, outbox row, usage and stored content', async () => {
    const o = await sender();
    const r = await send(o.token, email({ cc: ['Bob <bob@example.com>'], bcc: ['ada@example.com'], reply_to: 'support@acme.example', tags: [{ name: 'category', value: 'welcome' }], headers: { 'X-Campaign': 'spring' } }));
    assert.equal(r.status, 202, JSON.stringify(r.body));
    api.conforms('sendEmail', 202, r.body);
    assert.deepEqual([r.body.status, r.body.scheduled_at], ['accepted', null]);
    assert.match(String(r.headers['x-request-id']), /^req_/);

    const m = (await sql('SELECT * FROM flyttmail.messages WHERE id = $1', [r.body.id])).rows[0];
    assert.deepEqual([m.organization_id, m.domain_id, m.api_key_id, m.stream, m.message_status], [o.id, o.domainId, o.keyId, 'transactional', 'accepted']);
    assert.equal(m.from_address, 'Acme <hello@acme.example>');
    assert.deepEqual(m.reply_to, ['support@acme.example']);
    assert.deepEqual(m.headers, { 'X-Campaign': 'spring' });
    assert.match(m.content_ref, new RegExp(`^local:${o.id}/${r.body.id}/content\\.json$`));
    // The address given in to and bcc is one recipient, delivered once, as `to`. Addresses are lower-cased.
    const rec = (await sql('SELECT kind, email, status FROM flyttmail.recipients WHERE message_id = $1 ORDER BY id', [r.body.id])).rows;
    assert.deepEqual(rec, [{ kind: 'to', email: 'ada@example.com', status: 'pending' }, { kind: 'cc', email: 'bob@example.com', status: 'pending' }]);
    const outbox = (await sql('SELECT topic, payload, published_at FROM flyttmail.outbox WHERE organization_id = $1', [o.id])).rows;
    assert.deepEqual(outbox, [{ topic: 'send.transactional', payload: { message_id: r.body.id }, published_at: null }]);
    assert.deepEqual((await sql('SELECT type FROM flyttmail.email_events WHERE message_id = $1', [r.body.id])).rows, [{ type: 'accepted' }]);
    assert.equal((await api.call('GET', '/v1/account', { token: o.token })).body.usage.emails_today, 1);
    // The body is outside the database.
    assert.deepEqual(await readdir(join(api.contentDir, o.id, r.body.id)), ['content.json']);

    const got = await api.call('GET', `/v1/emails/${r.body.id}`, { token: o.token });
    assert.equal(got.status, 200);
    api.conforms('getEmail', 200, got.body);
    assert.deepEqual(
      [got.body.from, got.body.to, got.body.cc, got.body.bcc, got.body.subject, got.body.html, got.body.text, got.body.domain_id, got.body.message_id],
      ['Acme <hello@acme.example>', ['ada@example.com'], ['bob@example.com'], [], 'Hello', HTML, null, o.domainId, `<${r.body.id}@acme.example>`],
    );
    assert.deepEqual(got.body.recipients.map((x: { email: string; kind: string; status: string }) => [x.email, x.kind, x.status]), [['ada@example.com', 'to', 'pending'], ['bob@example.com', 'cc', 'pending']]);
    assert.deepEqual(got.body.tags, [{ name: 'category', value: 'welcome' }]);
  });

  test('validation: every problem is reported at once, in the contract shape, and nothing is persisted', async () => {
    const o = await sender();
    const cases: [unknown, string[]][] = [
      ['not an object', ['(body)']],
      [{ to: 'a@example.com', subject: 'x', html: HTML }, ['from']],
      [email({ to: undefined }), ['to']],
      [email({ to: [] }), ['to']],
      [email({ to: ['ok@example.com', 'not-an-address'] }), ['to[1]']],
      [email({ from: 'nobody' }), ['from']],
      [email({ colour: 'red' }), ['colour']],
      [email({ subject: undefined }), ['subject']],
      [email({ subject: 'two\r\nlines' }), ['subject']],
      [email({ html: undefined }), ['html']],
      [email({ template_id: '6f1c1d52-34a5-4c4e-9c6e-2b8f9d7a1e01' }), ['template_id']],
      [email({ variables: { a: 1 } }), ['variables']],
      [email({ headers: { From: 'evil@example.com' } }), ['headers.From']],
      [email({ headers: { 'X-Ok': 'a\r\nBcc: victim@example.com' } }), ['headers.X-Ok']],
      [email({ headers: { 'Bad Name': 'x' } }), ['headers.Bad Name']],
      [email({ headers: { 'X-Flyttmail-Pool': 'dedicated' } }), ['headers.X-Flyttmail-Pool']],
      [email({ headers: { 'x-flyttmail-anything': 'x' } }), ['headers.x-flyttmail-anything']],
      [email({ tags: [{ name: 'has space', value: 'x' }] }), ['tags[0]']],
      [email({ attachments: [{ filename: 'a.pdf', content: 'not base64!' }] }), ['attachments[0].content']],
      [email({ attachments: [{ filename: '../etc/passwd', content: 'aGk=' }] }), ['attachments[0].filename']],
      [email({ scheduled_at: 'tomorrow' }), ['scheduled_at']],
      [email({ scheduled_at: new Date(Date.now() + 31 * 86_400_000).toISOString() }), ['scheduled_at']],
      [email({ stream: 'bulk' }), ['stream']],
      [email({ to: Array.from({ length: 30 }, (_, i) => `t${i}@example.com`), cc: Array.from({ length: 21 }, (_, i) => `c${i}@example.com`) }), ['to']],
      [{ from: 'x', to: 3, colour: 1 }, ['from', 'to', 'colour', 'subject', 'html']],
    ];
    for (const [body, fields] of cases) {
      const r = await send(o.token, body);
      assert.equal(r.status, 422, `${JSON.stringify(body).slice(0, 120)} → ${r.status}`);
      api.conforms('sendEmail', 422, r.body);
      assert.deepEqual(r.body.error.details.map((d: { field: string }) => d.field).sort(), [...fields].sort(), JSON.stringify(r.body.error.details));
    }
    const big = Buffer.alloc(10 * 1024 * 1024 + 1).toString('base64');
    const tooBig = await send(o.token, email({ attachments: [{ filename: 'big.bin', content: big }] }));
    assert.deepEqual([tooBig.status, tooBig.body.error.details[0].field], [422, 'attachments']);
    const badKey = await send(o.token, email(), { 'idempotency-key': 'has space' });
    assert.deepEqual([badKey.status, badKey.body.error.details[0].field], [422, 'Idempotency-Key']);
    assert.equal(await count('messages', o.id), 0);
    assert.equal(await count('usage_records', o.id), 0);
  });

  test('domains: unknown and unverified domains are refused; a domain-restricted key sends only from its domain', async () => {
    const o = await sender();
    const unknown = await send(o.token, email({ from: 'x@other.example' }));
    assert.deepEqual([unknown.status, unknown.body.error.code, unknown.body.error.details[0].reason_code], [403, 'forbidden', 'domain_not_found']);
    api.conforms('sendEmail', 403, unknown.body);
    await domain(o.id, 'pending.example', 'pending');
    const pending = await send(o.token, email({ from: 'x@pending.example' }));
    assert.deepEqual([pending.status, pending.body.error.details[0].reason_code], [403, 'domain_not_verified']);

    // Another organization's verified domain is not ours: RLS hides it, so it is "not found".
    const other = await api.org('business', 'Other');
    await domain(other.id, 'theirs.example');
    assert.equal((await send(o.token, email({ from: 'x@theirs.example' }))).body.error?.details[0].reason_code, 'domain_not_found');

    const second = await domain(o.id, 'second.example');
    const key = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'only second', permission: 'sending', domain_id: second } });
    assert.equal(key.status, 201);
    const restricted = await send(key.body.token, email());
    assert.deepEqual([restricted.status, restricted.body.error.details[0].reason_code], [403, 'domain_restricted']);
    assert.equal((await send(key.body.token, email({ from: 'x@second.example' }))).status, 202);
    // A sending key sends but cannot read.
    assert.equal((await api.call('GET', '/v1/emails', { token: key.body.token })).status, 403);
    assert.equal(await count('messages', o.id), 1);
  });

  test('idempotency: a replay returns the stored response; a different body is 409; keys expire after 24 hours', async () => {
    const o = await sender();
    const h = { 'idempotency-key': 'order-1001' };
    const first = await send(o.token, email(), h);
    assert.equal(first.status, 202);
    assert.equal(first.headers['idempotency-replayed'], undefined);
    const again = await send(o.token, { ...email(), subject: 'Hello' }, h);
    assert.equal(again.status, 200);
    api.conforms('sendEmail', 200, again.body);
    assert.equal(again.headers['idempotency-replayed'], 'true');
    assert.deepEqual(again.body, first.body);
    // Same body with keys in another order: the same request.
    const reordered = Object.fromEntries(Object.entries(email()).reverse());
    assert.equal((await send(o.token, reordered, h)).status, 200);

    const conflict = await send(o.token, email({ subject: 'Different' }), h);
    assert.deepEqual([conflict.status, conflict.body.error.code], [409, 'idempotency_conflict']);
    api.conforms('sendEmail', 409, conflict.body);
    // A key is per operation and body: the same key on a batch is a different request.
    assert.equal((await api.call('POST', '/v1/emails/batch', { token: o.token, body: [email()], headers: h })).status, 409);
    // Keys are per organization.
    const other = await sender();
    assert.equal((await send(other.token, email(), h)).status, 202);

    assert.equal(await count('messages', o.id), 1);
    assert.equal((await api.call('GET', '/v1/account', { token: o.token })).body.usage.emails_today, 1, 'a replay uses no quota');

    await sql("UPDATE flyttmail.idempotency_keys SET created_at = now() - interval '24 hours 1 second' WHERE organization_id = $1", [o.id]);
    const fresh = await send(o.token, email({ subject: 'Different' }), h);
    assert.equal(fresh.status, 202, 'an expired key can be used again');
    assert.notEqual(fresh.body.id, first.body.id);
  });

  test('idempotency under concurrency: 20 simultaneous requests with one key create one message', async () => {
    const o = await sender();
    const results = await Promise.all(Array.from({ length: 20 }, () => send(o.token, email(), { 'idempotency-key': 'race' })));
    const statuses = results.map((r) => r.status).sort();
    assert.deepEqual(statuses, [200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 202]);
    assert.equal(new Set(results.map((r) => r.body.id)).size, 1);
    assert.equal(await count('messages', o.id), 1);
    assert.equal(await count('outbox', o.id), 1);
    // The losers' content was written before their transaction, then removed.
    assert.deepEqual(await readdir(join(api.contentDir, o.id)), [results[0].body.id]);
  });

  test('batch: all-or-nothing, in request order, quota for the whole batch', async () => {
    const o = await sender('test_free_fast');
    const ok = await api.call('POST', '/v1/emails/batch', { token: o.token, body: [email({ to: 'one@example.com' }), email({ to: 'two@example.com', html: undefined, text: 'Two' })] });
    assert.equal(ok.status, 202, JSON.stringify(ok.body));
    api.conforms('sendBatch', 202, ok.body);
    assert.equal(ok.body.data.length, 2);
    const firstTo = (await api.call('GET', `/v1/emails/${ok.body.data[0].id}`, { token: o.token })).body.to;
    assert.deepEqual(firstTo, ['one@example.com']);

    const bad = await api.call('POST', '/v1/emails/batch', { token: o.token, body: [email(), email({ to: 'nope' }), email({ from: 'x' })] });
    assert.equal(bad.status, 422);
    api.conforms('sendBatch', 422, bad.body);
    assert.deepEqual(bad.body.error.details.map((d: { index: number; field: string }) => [d.index, d.field]), [[1, 'to[0]'], [2, 'from']]);
    const unverified = await api.call('POST', '/v1/emails/batch', { token: o.token, body: [email(), email({ from: 'x@other.example' })] });
    assert.deepEqual([unverified.status, unverified.body.error.details[0].index], [403, 1]);
    for (const body of [[], {}, Array.from({ length: 101 }, () => email())]) {
      assert.equal((await api.call('POST', '/v1/emails/batch', { token: o.token, body })).status, 422);
    }
    assert.equal(await count('messages', o.id), 2);

    // Free plan: 100 a day. 2 used; 98 fit, 99 do not, and the refused batch leaves nothing behind.
    const over = await api.call('POST', '/v1/emails/batch', { token: o.token, body: Array.from({ length: 99 }, () => email()) });
    assert.deepEqual([over.status, over.body.error.code], [429, 'quota_exceeded']);
    api.conforms('sendBatch', 429, over.body);
    assert.ok(Number(over.headers['retry-after']) > 0);
    assert.equal(await count('messages', o.id), 2);
    assert.deepEqual((await readdir(join(api.contentDir, o.id))).length, 2, 'no content is left from the refused batch');
    assert.equal((await api.call('POST', '/v1/emails/batch', { token: o.token, body: Array.from({ length: 98 }, () => email()) })).status, 202);
    assert.equal((await send(o.token, email())).status, 429);
  });

  test('scheduling: plan feature, scheduled state, reschedule, cancel (quota given back), and the event timeline', async () => {
    const free = await sender('free');
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const refused = await send(free.token, email({ scheduled_at: at }));
    assert.deepEqual([refused.status, refused.body.error.details[0].reason_code], [403, 'plan_feature']);

    const o = await sender();
    const r = await send(o.token, email({ scheduled_at: at }));
    assert.equal(r.status, 202);
    assert.deepEqual([r.body.status, r.body.scheduled_at], ['scheduled', at]);
    assert.equal(await count('outbox', o.id), 0, 'a scheduled email is not queued yet');
    assert.equal((await sql('SELECT send_at FROM flyttmail.scheduled_messages WHERE message_id = $1', [r.body.id])).rows[0].send_at.toISOString(), at);
    // A time in the past means now.
    const past = await send(o.token, email({ scheduled_at: '2020-01-01T00:00:00Z' }));
    assert.deepEqual([past.body.status, past.body.scheduled_at], ['accepted', null]);

    const later = new Date(Date.now() + 7_200_000).toISOString();
    const moved = await api.call('PATCH', `/v1/emails/${r.body.id}`, { token: o.token, body: { scheduled_at: later } });
    assert.equal(moved.status, 200, JSON.stringify(moved.body));
    api.conforms('rescheduleEmail', 200, moved.body);
    assert.equal((await sql('SELECT send_at FROM flyttmail.scheduled_messages WHERE message_id = $1', [r.body.id])).rows[0].send_at.toISOString(), later);
    for (const body of [{ scheduled_at: '2020-01-01T00:00:00Z' }, { scheduled_at: 'soon' }, { when: later }]) {
      const bad = await api.call('PATCH', `/v1/emails/${r.body.id}`, { token: o.token, body });
      assert.equal(bad.status, 422, JSON.stringify(body));
    }
    const notScheduled = await api.call('PATCH', `/v1/emails/${past.body.id}`, { token: o.token, body: { scheduled_at: later } });
    assert.deepEqual([notScheduled.status, notScheduled.body.error.code], [409, 'invalid_state']);
    api.conforms('rescheduleEmail', 409, notScheduled.body);

    const usage = async () => (await api.call('GET', '/v1/account', { token: o.token })).body.usage.emails_today;
    assert.equal(await usage(), 2);
    const canceled = await api.call('POST', `/v1/emails/${r.body.id}/cancel`, { token: o.token });
    assert.equal(canceled.status, 200);
    api.conforms('cancelEmail', 200, canceled.body);
    assert.equal(canceled.body.status, 'canceled');
    assert.equal(await usage(), 1, 'canceling on the day of acceptance gives the quota back');
    assert.equal(await count('scheduled_messages', o.id), 0);
    const twice = await api.call('POST', `/v1/emails/${r.body.id}/cancel`, { token: o.token });
    assert.deepEqual([twice.status, twice.body.error.code], [409, 'invalid_state']);
    await sql("UPDATE flyttmail.messages SET message_status = 'sending' WHERE id = $1", [past.body.id]);
    assert.equal((await api.call('POST', `/v1/emails/${past.body.id}/cancel`, { token: o.token })).status, 409, 'a claimed email cannot be canceled');

    const ev = await api.call('GET', `/v1/emails/${r.body.id}/events`, { token: o.token });
    assert.equal(ev.status, 200);
    api.conforms('listEmailEvents', 200, ev.body);
    assert.deepEqual(ev.body.data.map((e: { type: string }) => e.type), ['email.accepted', 'email.scheduled', 'email.scheduled', 'email.canceled']);
    assert.deepEqual(ev.body.data[2].data, { scheduled_at: later, rescheduled: true });
    const page = await api.call('GET', `/v1/emails/${r.body.id}/events?limit=2&after=${ev.body.data[1].id}`, { token: o.token });
    assert.deepEqual([page.body.data.map((e: { type: string }) => e.type), page.body.has_more], [['email.scheduled', 'email.canceled'], false]);
  });

  test('content screening: executables, macro documents and blocked links are refused and recorded; IP links are reported', async () => {
    const o = await sender();
    const mz = Buffer.from([0x4d, 0x5a, 0x90, 0x00]).toString('base64');
    const cases: [Record<string, unknown>, string, string][] = [
      [{ attachments: [{ filename: 'invoice.exe', content: 'aGk=' }] }, 'attachment_blocked', 'attachments[0]'],
      [{ attachments: [{ filename: 'ok.pdf', content: 'aGk=' }, { filename: 'Report.DOCM', content: 'aGk=' }] }, 'attachment_blocked', 'attachments[1]'],
      [{ attachments: [{ filename: 'invoice.pdf', content: mz }] }, 'attachment_blocked', 'attachments[0]'],
      [{ html: '<a href="https://login.blocked.example/reset">reset</a>' }, 'link_blocked', 'html'],
      [{ html: undefined, text: 'Go to http://BLOCKED.example./x' }, 'link_blocked', 'html'],
    ];
    for (const [extra, reason, field] of cases) {
      const r = await send(o.token, email(extra));
      assert.equal(r.status, 422, JSON.stringify(extra));
      assert.deepEqual([r.body.error.details[0].reason_code, r.body.error.details[0].field], [reason, field]);
    }
    const events = (await sql("SELECT type, severity FROM flyttmail.security_events WHERE organization_id = $1 AND type LIKE 'content.%' ORDER BY created_at", [o.id])).rows;
    assert.deepEqual(events.map((e) => e.type), ['content.blocked_attachment', 'content.blocked_attachment', 'content.blocked_attachment', 'content.blocked_link', 'content.blocked_link']);
    assert.equal(await count('messages', o.id), 0);

    const ip = await send(o.token, email({ html: '<a href="http://203.0.113.9/login">log in</a>', attachments: [{ filename: 'terms.pdf', content: 'JVBERi0=', content_type: 'application/pdf' }] }));
    assert.equal(ip.status, 202);
    const signal = (await sql("SELECT details FROM flyttmail.security_events WHERE organization_id = $1 AND type = 'content.ip_link'", [o.id])).rows;
    assert.deepEqual(signal.map((s) => s.details), [{ host: '203.0.113.9', message_id: ip.body.id }]);
    const att = (await sql('SELECT filename, content_type, size_bytes, sha256, storage_ref FROM flyttmail.attachments WHERE message_id = $1', [ip.body.id])).rows[0];
    const pdf = Buffer.from('JVBERi0=', 'base64');
    assert.deepEqual([att.filename, att.content_type, Number(att.size_bytes), att.sha256], ['terms.pdf', 'application/pdf', pdf.length, createHash('sha256').update(pdf).digest('hex')]);
    assert.match(att.storage_ref, new RegExp(`^local:${o.id}/${ip.body.id}/attachment-0$`));
    assert.deepEqual((await readdir(join(api.contentDir, o.id, ip.body.id))).sort(), ['attachment-0', 'content.json']);
  });

  test('templates: rendered with escaped variables, a chosen version, and errors for unknown ones', async () => {
    const o = await sender();
    const t = (await sql("INSERT INTO flyttmail.templates (organization_id, name, current_version) VALUES ($1, 'welcome', 2) RETURNING id", [o.id])).rows[0].id;
    await sql(
      `INSERT INTO flyttmail.template_versions (organization_id, template_id, version, subject, html, text) VALUES
       ($1, $2, 1, 'Old {{ name }}', '<p>v1 {{ name }}</p>', NULL),
       ($1, $2, 2, 'Welcome {{ name }}', '<p>Hi {{ name }}, {{{ raw }}} {{ missing | "friend" }}</p>', 'Hi {{ name }}')`,
      [o.id, t],
    );
    const r = await send(o.token, { from: 'hello@acme.example', to: 'ada@example.com', template_id: t, variables: { name: '<Ada>', raw: '<b>bold</b>' } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    const got = (await api.call('GET', `/v1/emails/${r.body.id}`, { token: o.token })).body;
    assert.deepEqual([got.subject, got.html, got.text, got.template_id], ['Welcome <Ada>', '<p>Hi &lt;Ada&gt;, <b>bold</b> friend</p>', 'Hi <Ada>', t]);
    assert.equal((await sql('SELECT template_version FROM flyttmail.messages WHERE id = $1', [r.body.id])).rows[0].template_version, 2);

    const v1 = await send(o.token, { from: 'hello@acme.example', to: 'ada@example.com', subject: 'Own subject', template_id: t, template_version: 1, variables: { name: 'Ada' } });
    const got1 = (await api.call('GET', `/v1/emails/${v1.body.id}`, { token: o.token })).body;
    assert.deepEqual([got1.subject, got1.html], ['Own subject', '<p>v1 Ada</p>']);

    const missing = await send(o.token, { from: 'hello@acme.example', to: 'ada@example.com', template_id: '6f1c1d52-34a5-4c4e-9c6e-2b8f9d7a1e01' });
    assert.deepEqual([missing.status, missing.body.error.details[0].field], [422, 'template_id']);
    const noVersion = await send(o.token, { from: 'hello@acme.example', to: 'ada@example.com', template_id: t, template_version: 9 });
    assert.deepEqual([noVersion.status, noVersion.body.error.details[0].field], [422, 'template_version']);
    // Another organization's template is invisible.
    const other = await sender();
    assert.equal((await send(other.token, { from: 'hello@acme.example', to: 'ada@example.com', template_id: t })).status, 422);
  });

  test('listing: newest first, paging, status and stream filters', async () => {
    const o = await sender();
    const ids: string[] = [];
    for (const extra of [{}, { stream: 'marketing' }, { scheduled_at: new Date(Date.now() + 3_600_000).toISOString() }]) ids.push((await send(o.token, email(extra))).body.id);
    const all = await api.call('GET', '/v1/emails', { token: o.token });
    assert.equal(all.status, 200);
    api.conforms('listEmails', 200, all.body);
    assert.deepEqual(all.body.data.map((e: { id: string }) => e.id), [...ids].reverse());
    const p1 = await api.call('GET', '/v1/emails?limit=2', { token: o.token });
    assert.deepEqual([p1.body.data.map((e: { id: string }) => e.id), p1.body.has_more], [[ids[2], ids[1]], true]);
    const p2 = await api.call('GET', `/v1/emails?limit=2&after=${ids[1]}`, { token: o.token });
    assert.deepEqual([p2.body.data.map((e: { id: string }) => e.id), p2.body.has_more], [[ids[0]], false]);
    const back = await api.call('GET', `/v1/emails?limit=2&before=${ids[0]}`, { token: o.token });
    assert.deepEqual(back.body.data.map((e: { id: string }) => e.id), [ids[2], ids[1]]);
    assert.deepEqual((await api.call('GET', '/v1/emails?status=scheduled', { token: o.token })).body.data.map((e: { id: string }) => e.id), [ids[2]]);
    assert.deepEqual((await api.call('GET', '/v1/emails?stream=marketing', { token: o.token })).body.data.map((e: { id: string }) => e.id), [ids[1]]);
    for (const q of ['status=lost', 'stream=bulk', 'limit=0', 'colour=red']) {
      const r = await api.call('GET', `/v1/emails?${q}`, { token: o.token });
      assert.equal(r.status, 422, q);
      api.conforms('listEmails', 422, r.body);
    }
  });

  test('tenant isolation: another organization cannot see, list, cancel, reschedule or read events of an email (404)', async () => {
    const a = await sender();
    const b = await sender();
    const id = (await send(a.token, email({ scheduled_at: new Date(Date.now() + 3_600_000).toISOString() }))).body.id;
    assert.equal((await api.call('GET', '/v1/emails', { token: b.token })).body.data.length, 0);
    for (const [method, url, body] of [['GET', `/v1/emails/${id}`], ['GET', `/v1/emails/${id}/events`], ['POST', `/v1/emails/${id}/cancel`], ['PATCH', `/v1/emails/${id}`, { scheduled_at: new Date(Date.now() + 7_200_000).toISOString() }]] as const) {
      const r = await api.call(method, url, { token: b.token, body });
      assert.deepEqual([r.status, r.body.error.code], [404, 'not_found'], `${method} ${url}`);
    }
    assert.equal((await api.call('GET', '/v1/emails/not-a-uuid', { token: a.token })).status, 404);
    assert.equal((await sql('SELECT message_status FROM flyttmail.messages WHERE id = $1', [id])).rows[0].message_status, 'scheduled');
  });

  test('enforcement: an active block on the tenant, key, domain or stream stops sending; expired or overridden ones do not', async () => {
    const o = await sender();
    const block = (scope: string, target: string | null, opts: { expired?: boolean; stream?: string } = {}) =>
      sql(
        `INSERT INTO flyttmail.policy_actions (organization_id, action, scope, target_id, reason_code, issued_by, parameters, expires_at)
         VALUES ($1, 'block', $2, $3, 'abuse_review', 'administrator', $4, CASE WHEN $5 THEN now() - interval '1 minute' END)`,
        [o.id, scope, target, JSON.stringify(opts.stream ? { stream: opts.stream } : {}), opts.expired ?? false],
      );
    await block('tenant', null, { expired: true });
    assert.equal((await send(o.token, email())).status, 202, 'an expired block does not apply');
    await block('stream', null, { stream: 'marketing' });
    assert.equal((await send(o.token, email())).status, 202, 'a block on marketing leaves transactional alone');
    const m = await send(o.token, email({ stream: 'marketing' }));
    assert.deepEqual([m.status, m.body.error.details[0].reason_code], [403, 'abuse_review']);
    await block('api_key', o.keyId);
    const k = await send(o.token, email());
    assert.equal(k.status, 403);
    api.conforms('sendEmail', 403, k.body);
    await sql('UPDATE flyttmail.policy_actions SET overridden_at = now() WHERE organization_id = $1', [o.id]);
    assert.equal((await send(o.token, email())).status, 202, 'an overridden block does not apply');
    await block('domain', o.domainId);
    assert.equal((await send(o.token, email())).status, 403);
  });
});

test('white label: with HEADER_PREFIX, its X-<prefix>-… headers and FlyttMail\'s are both refused; others are kept', () => {
  const brand = mailBrand('Acmemail');
  const base = { from: 'hello@acme.example', to: 'ada@example.org', subject: 'Hi', text: 'Hi' };
  const fields = (headers: Record<string, string>) => parseSendRequest({ ...base, headers }, new Date(), brand).problems.map((p) => p.field);
  assert.deepEqual(fields({ 'X-Acmemail-Pool': 'dedicated', 'x-acmemail-id': 'x', 'X-Flyttmail-Pool': 'p' }), ['headers.X-Acmemail-Pool', 'headers.x-acmemail-id', 'headers.X-Flyttmail-Pool']);
  const ok = parseSendRequest({ ...base, headers: { 'X-Acme-Pool': 'a', 'X-Acmemailer-Id': 'b' } }, new Date(), brand);
  assert.deepEqual([ok.problems, ok.request?.headers], [[], { 'X-Acme-Pool': 'a', 'X-Acmemailer-Id': 'b' }]);
});
