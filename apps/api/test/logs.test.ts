// WP 1.8 (contract v1.2): the message log. Search emails by recipient, sender, tag, subject and acceptance time;
// each email's delivery attempts with every recipient's answer; the organization's activity feed, newest first.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { LocalContentStore } from '@flyttmail/content-store';
import { deliverMessage, type AttemptResult, type DeliveryDeps, type Envelope, type Transport } from '@flyttmail/delivery-worker';
import { skip, startApi, type Api } from './helpers.ts';

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

function stub(name: string, answer: (env: Envelope) => AttemptResult): Transport {
  return { name, send: async (_raw, env) => answer(env) };
}

describe('FlyttMail message log (WP 1.8)', { skip }, () => {
  let api: Api;
  before(async () => {
    api = await startApi();
  });
  after(async () => api?.close());

  const sql = (text: string, params: unknown[] = []) => api.harness.service.query(text, params);
  const deps = (transports: Transport[]): DeliveryDeps => ({
    pool: api.harness.service,
    store: new LocalContentStore(api.contentDir),
    secrets: { field: async () => KEY },
    transports,
    random: () => 0.5,
  });
  async function sender() {
    const o = await api.org('scale');
    await sql(
      `INSERT INTO flyttmail.domains (organization_id, domain_name, verification_status, dkim_selector, dkim_public_key, dkim_private_key_ref, verified_at)
       VALUES ($1, 'acme.example', 'verified', 'fm1', 'MIIB-test', 'secret://test/dkim', now())`,
      [o.id],
    );
    return o;
  }
  async function send(token: string, extra: Record<string, unknown> = {}) {
    const r = await api.call('POST', '/v1/emails', { token, body: { from: 'Acme <hello@acme.example>', to: 'ada@example.org', subject: 'Hello', text: 'Hi', ...extra } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    return r.body.id as string;
  }
  const list = async (token: string, q: string) => {
    const r = await api.call('GET', `/v1/emails?${q}`, { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    api.conforms('listEmails', 200, r.body);
    return r.body as { has_more: boolean; data: { id: string }[] };
  };
  const ids = async (token: string, q: string) => (await list(token, q)).data.map((e) => e.id);
  const activity = async (token: string, q = '') => {
    const r = await api.call('GET', `/v1/activity${q ? `?${q}` : ''}`, { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    api.conforms('listActivity', 200, r.body);
    return r.body as { has_more: boolean; data: { id: string; type: string; recipient: string | null; email_id: string; created_at: string }[] };
  };
  const acceptedAt = (id: string, at: string) => sql('UPDATE flyttmail.messages SET accepted_at = $2 WHERE id = $1', [id, at]);

  test('search: recipient (To, Cc or Bcc, any case), sender address, tag, subject text, acceptance window; combined and paged', async () => {
    const o = await sender();
    const a = await send(o.token, { to: 'Ada@Example.org', subject: 'Your receipt #100', tags: [{ name: 'category', value: 'receipt' }] });
    const b = await send(o.token, { to: 'bob@example.org', bcc: ['ada@example.org'], from: 'Billing <billing@acme.example>', subject: 'Invoice 50%_off', tags: [{ name: 'category', value: 'invoice' }] });
    const c = await send(o.token, { to: 'carol@example.org', cc: ['ADA@example.org'], from: 'billing@acme.example', subject: 'Receipt again', tags: [{ name: 'category', value: 'receipt' }, { name: 'shop', value: 'north' }] });
    const d = await send(o.token, { to: 'dave@example.org', subject: 'Hello' });
    await acceptedAt(a, '2026-03-01T10:00:00Z');
    await acceptedAt(b, '2026-03-02T10:00:00Z');
    await acceptedAt(c, '2026-03-03T10:00:00Z');
    await acceptedAt(d, '2026-03-04T10:00:00Z');

    assert.deepEqual(await ids(o.token, 'recipient=ada%40EXAMPLE.org'), [c, b, a]);
    assert.deepEqual(await ids(o.token, 'recipient=ada'), []);
    assert.deepEqual(await ids(o.token, 'from=BILLING%40acme.example'), [c, b]);
    assert.deepEqual(await ids(o.token, 'from=hello%40acme.example'), [d, a]);
    assert.deepEqual(await ids(o.token, 'from=acme.example'), []);
    assert.deepEqual(await ids(o.token, 'tag=category%3Areceipt'), [c, a]);
    assert.deepEqual(await ids(o.token, 'tag=shop%3Anorth'), [c]);
    assert.deepEqual(await ids(o.token, 'tag=category%3Arec'), []);
    assert.deepEqual(await ids(o.token, 'subject=RECEIPT'), [c, a]);
    // LIKE's own characters are text: `50%_` matches only the subject that has them.
    assert.deepEqual(await ids(o.token, 'subject=50%25_'), [b]);
    assert.deepEqual(await ids(o.token, 'subject=0%25'), [b]);
    assert.deepEqual(await ids(o.token, 'subject=_'), [b]);
    assert.deepEqual(await ids(o.token, 'accepted_after=2026-03-02T10:00:00Z'), [d, c, b]);
    assert.deepEqual(await ids(o.token, 'accepted_before=2026-03-02T10:00:00Z'), [a]);
    assert.deepEqual(await ids(o.token, 'accepted_after=2026-03-02T00:00:00%2B02:00&accepted_before=2026-03-04T10:00:00Z'), [c, b]);
    assert.deepEqual(await ids(o.token, 'recipient=ada%40example.org&tag=category%3Areceipt&subject=again'), [c]);

    // Filters keep across pages, both ways.
    const p1 = await list(o.token, 'recipient=ada%40example.org&limit=2');
    assert.deepEqual([p1.data.map((e) => e.id), p1.has_more], [[c, b], true]);
    const p2 = await list(o.token, `recipient=ada%40example.org&limit=2&after=${b}`);
    assert.deepEqual([p2.data.map((e) => e.id), p2.has_more], [[a], false]);
    const back = await list(o.token, `recipient=ada%40example.org&limit=1&before=${a}`);
    assert.deepEqual([back.data.map((e) => e.id), back.has_more], [[b], true]);
    assert.deepEqual((await list(o.token, `recipient=ada%40example.org&limit=2&before=${a}`)).data.map((e) => e.id), [c, b]);

    // Another organization's emails never match.
    const other = await sender();
    await send(other.token, { to: 'ada@example.org', subject: 'Your receipt' });
    assert.deepEqual(await ids(o.token, 'subject=your%20receipt'), [a]);
  });

  test('search: every bad filter is a 422 naming it, all at once', async () => {
    const o = await sender();
    const r = await api.call('GET', '/v1/emails?recipient=ab&from=x&tag=category&subject=&accepted_after=2026-03-01&accepted_before=yesterday', { token: o.token });
    assert.equal(r.status, 422);
    api.conforms('listEmails', 422, r.body);
    assert.deepEqual(r.body.error.details.map((d: { field: string }) => d.field).sort(), ['accepted_after', 'accepted_before', 'from', 'recipient', 'subject', 'tag']);
    for (const q of ['tag=a%20b%3Ac', `subject=${'x'.repeat(201)}`, `recipient=${'a'.repeat(321)}`, 'accepted_after=2026-13-45T99:00:00Z', 'nope=1']) {
      const bad = await api.call('GET', `/v1/emails?${q}`, { token: o.token });
      assert.equal(bad.status, 422, q);
    }
  });

  test('attempts: each try with its provider, failover included, and every recipient\'s answer; internals stay out', async () => {
    const o = await sender();
    const id = await send(o.token, { to: ['ada@example.org', 'gone@example.org'], cc: ['later@example.org'] });
    const fresh = await api.call('GET', `/v1/emails/${id}`, { token: o.token });
    api.conforms('getEmail', 200, fresh.body);
    assert.deepEqual(fresh.body.attempts, []);

    const down = stub('primary', () => ({ outcome: 'unavailable', stage: 'connect', response: 'ECONNREFUSED', code: 'ECONNECTION' }));
    const mixed = stub('backup', (env) => ({
      outcome: 'answered',
      stage: 'final_reply',
      recipients: env.to.map((email) =>
        email.startsWith('gone') ? { email, outcome: 'bounced', response: '550 5.1.1 No such user' } : email.startsWith('later') ? { email, outcome: 'deferred', response: '451 4.7.1 Try later' } : { email, outcome: 'accepted', response: '250 ok' },
      ),
      response: '250 ok',
      code: '250',
      providerMessageId: null,
    }));
    await deliverMessage(deps([down, mixed]), { message_id: id, organization_id: o.id });

    const got = await api.call('GET', `/v1/emails/${id}`, { token: o.token });
    assert.equal(got.status, 200);
    api.conforms('getEmail', 200, got.body);
    const attempts = got.body.attempts as Record<string, unknown>[];
    assert.deepEqual(
      attempts.map((a) => [a.attempt, a.provider, a.outcome, a.smtp_stage, a.response_code, a.response]),
      [
        [1, 'primary', 'deferred', 'connect', 'ECONNECTION', 'ECONNREFUSED'],
        [1, 'backup', 'sent', 'final_reply', '250', '250 ok'],
      ],
    );
    assert.deepEqual(attempts[0].recipients, []);
    assert.deepEqual(
      (attempts[1].recipients as { email: string }[]).sort((x, y) => x.email.localeCompare(y.email)),
      [
        { email: 'ada@example.org', outcome: 'accepted', response: '250 ok' },
        { email: 'gone@example.org', outcome: 'bounced', response: '550 5.1.1 No such user' },
        { email: 'later@example.org', outcome: 'deferred', response: '451 4.7.1 Try later' },
      ],
    );
    for (const a of attempts) {
      assert.ok(!Number.isNaN(Date.parse(a.started_at as string)) && !Number.isNaN(Date.parse(a.finished_at as string)));
      assert.deepEqual(Object.keys(a).sort(), ['attempt', 'finished_at', 'outcome', 'provider', 'recipients', 'response', 'response_code', 'smtp_stage', 'started_at']);
    }
    const stored = await sql('SELECT recipients FROM flyttmail.delivery_attempts WHERE message_id = $1 ORDER BY (routing_decision->>\'position\')::int', [id]);
    assert.deepEqual(stored.rows.map((r) => r.recipients.length), [0, 3]);
  });

  test('activity: every email\'s events newest first, by type, email and recipient, paged both ways; unsubscribes and other tenants stay out', async () => {
    const o = await sender();
    const a = await send(o.token, { to: ['ada@example.org', 'bob@example.org'] });
    const b = await send(o.token, { to: 'Carol@example.org' });
    const deferAll = stub('t', (env) => ({ outcome: 'answered', stage: 'final_reply', recipients: env.to.map((email) => ({ email, outcome: 'deferred', response: '451 later' })), response: '451 later', code: '451', providerMessageId: null }));
    await deliverMessage(deps([deferAll]), { message_id: b, organization_id: o.id });
    const ada = (await sql("SELECT id FROM flyttmail.recipients WHERE message_id = $1 AND email = 'ada@example.org'", [a])).rows[0].id;
    await sql("INSERT INTO flyttmail.email_events (organization_id, message_id, recipient_id, type) VALUES ($1, $2, $3, 'unsubscribed')", [o.id, a, ada]);
    const other = await sender();
    await send(other.token);

    const all = await activity(o.token);
    assert.equal(all.has_more, false);
    assert.ok(all.data.every((e) => e.email_id === a || e.email_id === b));
    assert.ok(!all.data.some((e) => (e.type as string) === 'email.unsubscribed'));
    const keys = all.data.map((e) => [e.created_at, e.id].join(' '));
    assert.deepEqual(keys, [...keys].sort().reverse(), 'newest first');
    const expected = (await sql("SELECT id FROM flyttmail.email_events WHERE organization_id = $1 AND type <> 'unsubscribed' ORDER BY occurred_at DESC, id DESC", [o.id])).rows.map((r) => r.id);
    assert.deepEqual(all.data.map((e) => e.id), expected);
    // Two acceptances and one deferral.
    assert.deepEqual(all.data.map((e) => e.type).sort(), ['email.accepted', 'email.accepted', 'email.delivery_delayed']);

    const delayed = await activity(o.token, 'type=email.delivery_delayed');
    assert.deepEqual(delayed.data.map((e) => [e.type, e.recipient, e.email_id]), [['email.delivery_delayed', 'carol@example.org', b]]);
    assert.deepEqual((await activity(o.token, `email_id=${a}`)).data.map((e) => e.type), ['email.accepted']);
    assert.deepEqual((await activity(o.token, 'recipient=CAROL%40example.org')).data.map((e) => e.type), ['email.delivery_delayed']);
    assert.deepEqual((await activity(o.token, `email_id=${a}&type=email.sent`)).data, []);

    const p1 = await activity(o.token, 'limit=2');
    assert.deepEqual([p1.data.map((e) => e.id), p1.has_more], [expected.slice(0, 2), true]);
    const p2 = await activity(o.token, `limit=2&after=${expected[1]}`);
    assert.deepEqual([p2.data.map((e) => e.id), p2.has_more], [expected.slice(2), false]);
    const back = await activity(o.token, `limit=1&before=${expected[2]}`);
    assert.deepEqual([back.data.map((e) => e.id), back.has_more], [[expected[1]], true]);
    // A page before a cursor is still newest first.
    assert.deepEqual((await activity(o.token, `limit=2&before=${expected[2]}`)).data.map((e) => e.id), expected.slice(0, 2));

    // Another tenant's event, an unsubscribe, or no event at all, is not a cursor; bad filters are 422s.
    const foreign = (await sql('SELECT id FROM flyttmail.email_events WHERE organization_id = $1 LIMIT 1', [other.id])).rows[0].id;
    const unsub = (await sql("SELECT id FROM flyttmail.email_events WHERE type = 'unsubscribed' AND message_id = $1", [a])).rows[0].id;
    for (const q of [`after=${foreign}`, `before=${unsub}`, 'type=email.unsubscribed', 'type=deferred', 'email_id=nope', 'recipient=ab', 'limit=0', 'extra=1']) {
      const r = await api.call('GET', `/v1/activity?${q}`, { token: o.token });
      assert.equal(r.status, 422, q);
      api.conforms('listActivity', 422, r.body);
    }
    assert.equal((await api.call('GET', '/v1/activity')).status, 401);
  });
});
