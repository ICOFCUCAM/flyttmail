// Signed webhooks (WP 2.3): endpoints through the API (contract operations createWebhook … listWebhookDeliveries, and
// replayWebhookDelivery of contract v1.1),
// deliveries created by the database with the event, and the webhook worker posting them to an HTTPS receiver,
// signed with Standard Webhooks and checked with the standardwebhooks library, with retries, the delivery log,
// secret rotation and operator replay.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { Webhook } from 'standardwebhooks';
import { jsonContent } from '@flyttmail/api-contracts';
import { LocalContentStore } from '@flyttmail/content-store';
import { deliverMessage, type AttemptResult, type Envelope, type Transport } from '@flyttmail/delivery-worker';
import { claimDeliveries, deliverOne, runOnce, type WebhookDeps } from '@flyttmail/webhook-worker';
import { receiver, type Receiver } from '@flyttmail/webhook-worker/testing';
import { skip, startApi, type Api } from './helpers.ts';

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

/** A relay that accepts every recipient, or bounces the ones the test names. */
function relay(bounce: string[] = []): Transport {
  return {
    name: 'smtp',
    async send(_raw, env: Envelope): Promise<AttemptResult> {
      return {
        outcome: 'answered',
        stage: 'final_reply',
        recipients: env.to.map((email) => (bounce.includes(email) ? { email, outcome: 'bounced' as const, response: '550 5.1.1 user unknown' } : { email, outcome: 'accepted' as const, response: '250 ok' })),
        response: '250 ok',
        code: '250',
        providerMessageId: null,
      };
    },
  };
}

describe('FlyttMail signed webhooks (WP 2.3)', { skip }, () => {
  let api: Api;
  let hook: Receiver;
  before(async () => {
    api = await startApi();
    hook = await receiver('hooks.test');
  });
  after(async () => {
    await hook?.close();
    await api?.close();
  });

  const sql = (text: string, params: unknown[] = []) => api.harness.service.query(text, params);
  const toLocal = async () => [{ address: '127.0.0.1', family: 4 }];
  const deps = (extra: Partial<WebhookDeps> = {}): WebhookDeps => ({
    pool: api.harness.service,
    secrets: api.secrets,
    http: { allowPrivateNetworks: true, resolve: toLocal, ca: hook.cert, timeoutMs: 2000 },
    random: () => 0.5,
    log: () => {},
    ...extra,
  });
  /** Due deliveries of one endpoint only, so tests do not deliver each other's. */
  const forEndpoint = async (endpointId: string) => {
    await sql("UPDATE flyttmail.webhook_deliveries SET next_attempt_at = now() + interval '1 hour' WHERE endpoint_id <> $1 AND status IN ('pending', 'retrying')", [endpointId]);
  };
  const due = (endpointId: string) => sql("UPDATE flyttmail.webhook_deliveries SET next_attempt_at = now() - interval '1 second' WHERE endpoint_id = $1 AND status IN ('pending', 'retrying')", [endpointId]);
  const deliveries = async (endpointId: string) =>
    (await sql('SELECT id, event_id, event_type, status, attempts, last_status_code, last_error, next_attempt_at, payload FROM flyttmail.webhook_deliveries WHERE endpoint_id = $1 ORDER BY created_at, event_type', [endpointId])).rows;

  async function sender(plan = 'business') {
    const o = await api.org(plan);
    await sql(
      `INSERT INTO flyttmail.domains (organization_id, domain_name, verification_status, dkim_selector, dkim_public_key, dkim_private_key_ref, verified_at)
       VALUES ($1, 'acme.example', 'verified', 'fm1', 'MIIB-test', 'secret://test/dkim', now())`,
      [o.id],
    );
    return o;
  }
  async function endpoint(o: { token: string }, events: string[] = ['*'], path = `/h/${randomUUID()}`) {
    const r = await api.call('POST', '/v1/webhooks', { token: o.token, body: { url: hook.url(path), events } });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    api.conforms('createWebhook', 201, r.body);
    return { id: r.body.id as string, secret: r.body.signing_secret as string, path };
  }
  async function sent(o: { id: string; token: string }, extra: Record<string, unknown> = {}, transport = relay()) {
    const r = await api.call('POST', '/v1/emails', { token: o.token, body: { from: 'Acme <hello@acme.example>', to: 'ada@example.org', subject: 'Hello', text: 'Hi', tags: [{ name: 'kind', value: 'welcome' }], ...extra } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    await deliverMessage({ pool: api.harness.service, store: new LocalContentStore(api.contentDir), secrets: { field: async () => KEY }, transports: [transport], random: () => 0.5 }, { organization_id: o.id, message_id: r.body.id });
    return r.body.id as string;
  }
  const at = (path: string) => hook.received.filter((x) => x.path === path);
  const payloadSchema = () => api.contract.validator(jsonContent((api.contract.api as { webhooks: { event: { post: { requestBody: Record<string, unknown> } } } }).webhooks.event.post.requestBody)!.schema);

  // --- Endpoints ---------------------------------------------------------------------------------------------------

  test('endpoints: create (secret shown once, kept only in the secret store), list, get, update, delete', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.delivered', 'email.bounced']);
    assert.match(e.secret, /^whsec_/);
    const row = (await sql('SELECT signing_secret_ref, url, event_types FROM flyttmail.webhook_endpoints WHERE id = $1', [e.id])).rows[0];
    assert.match(row.signing_secret_ref, new RegExp(`^local:webhooks/${o.id}/${e.id}/[0-9a-f]{12}$`));
    assert.equal(await api.secrets.field(row.signing_secret_ref, 'signing_secret'), e.secret);
    const dump = JSON.stringify((await sql('SELECT * FROM flyttmail.webhook_endpoints WHERE id = $1', [e.id])).rows);
    assert.ok(!dump.includes(e.secret.slice(6)), 'the secret is not in the database');

    const got = await api.call('GET', `/v1/webhooks/${e.id}`, { token: o.token });
    api.conforms('getWebhook', 200, got.body);
    assert.equal(got.body.signing_secret, undefined, 'never shown again');
    const list = await api.call('GET', '/v1/webhooks', { token: o.token });
    api.conforms('listWebhooks', 200, list.body);
    assert.deepEqual(list.body.data.map((w: { id: string }) => w.id), [e.id]);
    const upd = await api.call('PATCH', `/v1/webhooks/${e.id}`, { token: o.token, body: { enabled: false, events: ['*'] } });
    api.conforms('updateWebhook', 200, upd.body);
    assert.deepEqual([upd.body.enabled, upd.body.events], [false, ['*']]);
    const del = await api.call('DELETE', `/v1/webhooks/${e.id}`, { token: o.token });
    api.conforms('deleteWebhook', 200, del.body);
    assert.equal((await api.call('GET', `/v1/webhooks/${e.id}`, { token: o.token })).status, 404);
    await assert.rejects(api.secrets.get(row.signing_secret_ref), /not_found/, 'the secret is removed with the endpoint');
    assert.deepEqual(
      (await sql("SELECT type FROM flyttmail.security_events WHERE organization_id = $1 AND type LIKE 'webhook.%' ORDER BY created_at", [o.id])).rows.map((r) => r.type),
      ['webhook.created', 'webhook.updated', 'webhook.deleted'],
    );
  });

  test('endpoints: validation (https, public hosts, known events), plan feature, sending keys, other tenants', async () => {
    const o = await sender();
    const bad = async (body: unknown, field: string) => {
      const r = await api.call('POST', '/v1/webhooks', { token: o.token, body });
      assert.equal(r.status, 422, JSON.stringify(body));
      api.conforms('createWebhook', 422, r.body);
      assert.ok(r.body.error.details.some((d: { field: string }) => d.field === field), JSON.stringify(r.body));
    };
    await bad({ url: 'http://hooks.example/x', events: ['*'] }, 'url');
    await bad({ url: 'https://localhost/x', events: ['*'] }, 'url');
    await bad({ url: 'https://10.0.0.1/x', events: ['*'] }, 'url');
    await bad({ url: 'https://[::1]/x', events: ['*'] }, 'url');
    await bad({ url: 'https://169.254.169.254/latest', events: ['*'] }, 'url');
    await bad({ url: 'https://metadata.internal/x', events: ['*'] }, 'url');
    await bad({ url: 'https://intranet/x', events: ['*'] }, 'url');
    await bad({ url: 'https://u:p@hooks.example/x', events: ['*'] }, 'url');
    await bad({ url: 'https://hooks.example/x', events: ['email.nope'] }, 'events');
    await bad({ url: 'https://hooks.example/x', events: ['email.sent', 'email.sent'] }, 'events');
    await bad({ url: 'https://hooks.example/x', events: [] }, 'events');
    await bad({ url: 'https://hooks.example/x' }, 'events');
    await bad({ events: ['*'] }, 'url');
    await bad({ url: 'https://hooks.example/x', events: ['*'], secret: 'mine' }, 'secret');
    assert.equal((await api.call('PATCH', `/v1/webhooks/${randomUUID()}`, { token: o.token, body: {} })).status, 422);

    const free = await api.org('free');
    const r = await api.call('POST', '/v1/webhooks', { token: free.token, body: { url: 'https://hooks.example/x', events: ['*'] } });
    assert.equal(r.status, 403);
    assert.equal(r.body.error.details[0].reason_code, 'plan_feature');
    assert.equal((await sql('SELECT count(*)::int AS n FROM flyttmail.webhook_endpoints WHERE organization_id = $1', [free.id])).rows[0].n, 0);

    const key = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'send', permission: 'sending' } });
    assert.equal((await api.call('POST', '/v1/webhooks', { token: key.body.token, body: { url: 'https://hooks.example/x', events: ['*'] } })).status, 403);

    const e = await endpoint(o);
    const other = await sender();
    for (const [m, u] of [['GET', `/v1/webhooks/${e.id}`], ['PATCH', `/v1/webhooks/${e.id}`], ['DELETE', `/v1/webhooks/${e.id}`], ['POST', `/v1/webhooks/${e.id}/rotate-secret`], ['GET', `/v1/webhooks/${e.id}/deliveries`]] as const)
      assert.equal((await api.call(m, u, { token: other.token, body: m === 'PATCH' ? { enabled: false } : undefined })).status, 404, `${m} ${u}`);
    assert.deepEqual((await api.call('GET', '/v1/webhooks', { token: other.token })).body.data, []);
  });

  test('endpoints: at most 20 per organization (403 endpoint_limit), with nothing left in the secret store', async () => {
    const o = await sender();
    for (let i = 0; i < 20; i++) await endpoint(o, ['email.sent']);
    const before = (await sql('SELECT count(*)::int AS n FROM flyttmail.webhook_endpoints WHERE organization_id = $1', [o.id])).rows[0].n;
    const r = await api.call('POST', '/v1/webhooks', { token: o.token, body: { url: 'https://hooks.example/x', events: ['*'] } });
    assert.equal(r.status, 403);
    api.conforms('createWebhook', 403, r.body);
    assert.equal(r.body.error.details[0].reason_code, 'endpoint_limit');
    assert.equal(before, 20);
    assert.equal((await sql('SELECT count(*)::int AS n FROM flyttmail.webhook_endpoints WHERE organization_id = $1', [o.id])).rows[0].n, 20);
  });

  test('endpoints: without a secret store, creating one is 503 and nothing is stored', async () => {
    const bare = await startApi({ secrets: undefined });
    try {
      const o = await bare.org();
      const r = await bare.call('POST', '/v1/webhooks', { token: o.token, body: { url: 'https://hooks.example/x', events: ['*'] } });
      assert.equal(r.status, 503);
      assert.equal(r.body.error.code, 'service_unavailable');
      assert.equal((await bare.harness.service.query('SELECT count(*)::int AS n FROM flyttmail.webhook_endpoints')).rows[0].n, 0);
    } finally {
      await bare.close();
    }
  });

  // --- Fan-out ----------------------------------------------------------------------------------------------------

  test('fan-out: one delivery per subscribed, enabled endpoint, in the transaction of the event', async () => {
    const o = await sender();
    const all = await endpoint(o, ['*']);
    const bounces = await endpoint(o, ['email.bounced']);
    const off = await endpoint(o, ['*']);
    await api.call('PATCH', `/v1/webhooks/${off.id}`, { token: o.token, body: { enabled: false } });
    const id = await sent(o, { to: ['ada@example.org', 'gone@example.org'] }, relay(['gone@example.org']));
    // accepted is internal; sent (ada) and bounced (gone) are announced.
    assert.deepEqual((await deliveries(all.id)).map((d) => d.event_type).sort(), ['email.bounced', 'email.sent']);
    assert.deepEqual((await deliveries(bounces.id)).map((d) => d.event_type), ['email.bounced']);
    assert.deepEqual(await deliveries(off.id), []);
    // An event that is rolled back announces nothing.
    const c = await api.harness.service.connect();
    try {
      await c.query('BEGIN');
      await c.query("INSERT INTO flyttmail.email_events (organization_id, message_id, type) VALUES ($1, $2, 'delivered')", [o.id, id]);
      assert.equal((await c.query("SELECT count(*)::int AS n FROM flyttmail.webhook_deliveries WHERE endpoint_id = $1 AND event_type = 'email.delivered'", [all.id])).rows[0].n, 1);
      await c.query('ROLLBACK');
    } finally {
      c.release();
    }
    assert.equal((await deliveries(all.id)).filter((d) => d.event_type === 'email.delivered').length, 0);
    // Events written by the API under row-level security fan out too (scheduled, canceled).
    const s = await api.call('POST', '/v1/emails', { token: o.token, body: { from: 'hello@acme.example', to: 'ada@example.org', subject: 'Later', text: 'x', scheduled_at: new Date(Date.now() + 3_600_000).toISOString() } });
    await api.call('POST', `/v1/emails/${s.body.id}/cancel`, { token: o.token });
    const types = (await deliveries(all.id)).map((d) => d.event_type);
    assert.ok(types.includes('email.scheduled') && types.includes('email.canceled'), types.join());
  });

  // --- Delivery ---------------------------------------------------------------------------------------------------

  test('delivery: signed (Standard Webhooks), the contract payload, the delivery log; no Bcc, no internals', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    const id = await sent(o, { to: ['ada@example.org'], cc: ['bob@example.org'], bcc: ['secret@example.org'] });
    await forEndpoint(e.id);
    assert.equal(await runOnce(deps()), 3);
    const got = at(e.path);
    assert.equal(got.length, 3);
    const validate = payloadSchema();
    for (const g of got) {
      const verified = new Webhook(e.secret).verify(g.body, g.headers) as { id: string; type: string; data: Record<string, unknown> };
      assert.ok(validate(verified), JSON.stringify(validate.errors));
      assert.equal(g.headers['webhook-id'], verified.id, 'webhook-id is the event id (CD-05)');
      assert.equal(g.headers['content-type'], 'application/json');
      assert.equal(verified.type, 'email.sent');
      assert.deepEqual([verified.data.email_id, verified.data.message_id, verified.data.from, verified.data.subject, verified.data.stream], [id, `<${id}@acme.example>`, 'Acme <hello@acme.example>', 'Hello', 'transactional']);
      assert.deepEqual(verified.data.to, ['ada@example.org']);
      assert.deepEqual(verified.data.tags, [{ name: 'kind', value: 'welcome' }]);
      assert.ok(!g.body.includes('transport') && !g.body.includes('"smtp"'), 'internal details stay inside');
    }
    assert.deepEqual(got.map((g) => JSON.parse(g.body).data.recipient).sort(), ['ada@example.org', 'bob@example.org', 'secret@example.org']);
    assert.ok(got.every((g) => !JSON.parse(g.body).data.to.includes('secret@example.org')), 'a Bcc recipient is never listed in to');
    const log = await api.call('GET', `/v1/webhooks/${e.id}/deliveries`, { token: o.token });
    api.conforms('listWebhookDeliveries', 200, log.body);
    assert.deepEqual(log.body.data.map((d: { status: string; attempts: number; last_status_code: number }) => `${d.status}:${d.attempts}:${d.last_status_code}`), ['succeeded:1:200', 'succeeded:1:200', 'succeeded:1:200']);
    const page = await api.call('GET', `/v1/webhooks/${e.id}/deliveries?limit=2`, { token: o.token });
    assert.equal(page.body.has_more, true);
    const rest = await api.call('GET', `/v1/webhooks/${e.id}/deliveries?limit=2&after=${page.body.data[1].id}`, { token: o.token });
    assert.deepEqual([rest.body.data.length, rest.body.has_more], [1, false]);
    assert.equal(await runOnce(deps()), 0, 'nothing is sent twice');
  });

  test('delivery: bounce details and message-level events (recipient "")', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.bounced', 'email.scheduled']);
    await sent(o, { to: ['gone@example.org'] }, relay(['gone@example.org']));
    await api.call('POST', '/v1/emails', { token: o.token, body: { from: 'hello@acme.example', to: 'ada@example.org', subject: 'Later', text: 'x', scheduled_at: new Date(Date.now() + 3_600_000).toISOString() } });
    await forEndpoint(e.id);
    await runOnce(deps());
    const bodies = at(e.path).map((g) => JSON.parse(g.body));
    const b = bodies.find((x) => x.type === 'email.bounced');
    assert.deepEqual(b.data.bounce, { type: 'permanent', smtp_code: 550, diagnostic: '550 5.1.1 user unknown' });
    assert.equal(b.data.recipient, 'gone@example.org');
    const s = bodies.find((x) => x.type === 'email.scheduled');
    assert.equal(s.data.recipient, '');
    assert.deepEqual(s.data.to, ['ada@example.org']);
    assert.ok(s.data.scheduled_at);
    const validate = payloadSchema();
    for (const x of bodies) assert.ok(validate(x), JSON.stringify(validate.errors));
  });

  test('retries: a failing receiver is retried with jittered backoff, the same body and webhook-id, then failed; replay', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    const id = await sent(o);
    await forEndpoint(e.id);
    hook.answer = (r) => (r.path === e.path ? { status: 500 } : { status: 200 });
    try {
      const d = deps({ maxAttempts: 3, backoffSeconds: [10, 100] });
      assert.equal(await runOnce(d), 1);
      let [row] = await deliveries(e.id);
      assert.deepEqual([row.status, row.attempts, row.last_status_code, row.last_error], ['retrying', 1, 500, 'HTTP 500']);
      const wait = (row.next_attempt_at.getTime() - Date.now()) / 1000;
      assert.ok(wait > 3 && wait <= 5.5, `full jitter of the first cap (10 s × 0.5): ${wait}`);
      assert.equal(await runOnce(d), 0, 'not before it is due');
      // What the payload is built from changes after the first attempt: retries still send the first body.
      await sql("UPDATE flyttmail.messages SET subject = 'Changed afterwards' WHERE id = $1", [id]);
      await due(e.id);
      await runOnce(d);
      await due(e.id);
      await runOnce(d);
      [row] = await deliveries(e.id);
      assert.deepEqual([row.status, row.attempts, row.next_attempt_at], ['failed', 3, null]);
      const tries = at(e.path);
      assert.equal(tries.length, 3);
      assert.equal(new Set(tries.map((t) => t.body)).size, 1, 'the same bytes every time');
      assert.equal(new Set(tries.map((t) => t.headers['webhook-id'])).size, 1);
      // Operator replay: back to pending, sent again (and signed afresh).
      hook.answer = () => ({ status: 204 });
      const rep = await api.admin('POST', `/admin/webhook-deliveries/${row.id}/replay`);
      assert.equal(rep.status, 200);
      assert.deepEqual([rep.body.status, rep.body.attempts], ['pending', 0]);
      await runOnce(d);
      [row] = await deliveries(e.id);
      assert.deepEqual([row.status, row.attempts, row.last_status_code], ['succeeded', 1, 204]);
      assert.equal(at(e.path).at(-1)!.body, tries[0]!.body);
      assert.equal((await api.admin('POST', `/admin/webhook-deliveries/${randomUUID()}/replay`)).status, 404);
      assert.equal((await api.call('POST', `/admin/webhook-deliveries/${row.id}/replay`, { token: o.token })).status, 401, 'operators only');
    } finally {
      hook.answer = () => ({ status: 200 });
    }
  });

  test('customer replay (contract v1.1): succeeded and failed deliveries again; in progress 409; scope and tenants', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    await sent(o, { to: ['ok@example.org', 'bad@example.org'] });
    await forEndpoint(e.id);
    hook.answer = (r) => (JSON.parse(r.body).data.recipient === 'bad@example.org' ? { status: 500 } : { status: 200 });
    try {
      await runOnce(deps({ maxAttempts: 1 }));
      const rows = await deliveries(e.id);
      const ok = rows.find((r) => r.status === 'succeeded')!;
      const bad = rows.find((r) => r.status === 'failed')!;
      const firstBody = at(e.path).find((g) => JSON.parse(g.body).data.recipient === 'ok@example.org')!.body;
      const replay = (id: string, token = o.token, endpointId = e.id) => api.call('POST', `/v1/webhooks/${endpointId}/deliveries/${id}/replay`, { token });

      const r1 = await replay(ok.id);
      assert.equal(r1.status, 200, JSON.stringify(r1.body));
      api.conforms('replayWebhookDelivery', 200, r1.body);
      assert.deepEqual([r1.body.id, r1.body.status, r1.body.attempts, r1.body.last_status_code, r1.body.last_error], [ok.id, 'pending', 0, null, null]);
      const again = await replay(ok.id);
      assert.equal(again.status, 409, 'a delivery already queued again is in progress');
      api.conforms('replayWebhookDelivery', 409, again.body);
      assert.deepEqual([again.body.error.code, again.body.error.details[0].reason_code], ['invalid_state', 'delivery_in_progress']);
      assert.equal((await replay(bad.id)).status, 200);

      hook.answer = () => ({ status: 200 });
      assert.equal(await runOnce(deps()), 2);
      const resent = at(e.path).filter((g) => JSON.parse(g.body).data.recipient === 'ok@example.org');
      assert.equal(resent.length, 2);
      assert.equal(resent[1]!.body, firstBody, 'the same body');
      assert.equal(resent[1]!.headers['webhook-id'], resent[0]!.headers['webhook-id'], 'the same webhook-id');
      new Webhook(e.secret).verify(resent[1]!.body, resent[1]!.headers);
      assert.ok((await deliveries(e.id)).every((r) => r.status === 'succeeded'));
      assert.deepEqual(
        (await sql("SELECT details->>'by' AS by, details->>'previous_status' AS prev FROM flyttmail.security_events WHERE organization_id = $1 AND type = 'webhook.replayed' ORDER BY created_at", [o.id])).rows.map((r) => `${r.by}:${r.prev}`),
        ['customer:succeeded', 'customer:failed'],
      );

      // Another endpoint's path, another organization, a sending key, unknown and malformed ids.
      const other = await endpoint(o, ['email.sent']);
      assert.equal((await replay(ok.id, o.token, other.id)).status, 404);
      const stranger = await sender();
      assert.equal((await replay(ok.id, stranger.token)).status, 404);
      const key = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'send', permission: 'sending' } });
      assert.equal((await replay(ok.id, key.body.token)).status, 403);
      const missing = await replay(randomUUID());
      assert.equal(missing.status, 404);
      api.conforms('replayWebhookDelivery', 404, missing.body);
      assert.equal((await replay('nope')).status, 404);
      assert.equal((await deliveries(e.id)).filter((r) => r.status === 'pending').length, 0, 'none of those queued anything');
    } finally {
      hook.answer = () => ({ status: 200 });
    }
  });

  test('retries: timeouts, refused connections and redirects count as failures; replay-failed for an endpoint', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    await sent(o, { to: ['a@example.org', 'b@example.org', 'c@example.org'] });
    await forEndpoint(e.id);
    hook.answer = (r) => (JSON.parse(r.body).data.recipient === 'a@example.org' ? { status: 200, delayMs: 1500 } : { status: 301, location: 'https://elsewhere.test/' });
    try {
      await runOnce(deps({ maxAttempts: 1, http: { allowPrivateNetworks: true, resolve: toLocal, ca: hook.cert, timeoutMs: 500 } }));
      const rows = await deliveries(e.id);
      assert.deepEqual(rows.map((r) => r.status), ['failed', 'failed', 'failed']);
      assert.deepEqual(rows.map((r) => r.last_error ?? '').sort(), ['HTTP 301', 'HTTP 301', 'timeout after 500 ms']);
      // Nothing listens: connection refused.
      await sql("UPDATE flyttmail.webhook_endpoints SET url = 'https://hooks.test:1/x' WHERE id = $1", [e.id]);
      const r1 = await api.admin('POST', `/admin/webhooks/${e.id}/replay-failed`, {});
      assert.deepEqual([r1.status, r1.body.replayed], [200, 3]);
      await runOnce(deps({ maxAttempts: 1 }));
      assert.ok((await deliveries(e.id)).every((r) => r.status === 'failed' && r.last_error === 'ECONNREFUSED'));
      await sql('UPDATE flyttmail.webhook_endpoints SET url = $2 WHERE id = $1', [e.id, hook.url(e.path)]);
      hook.answer = () => ({ status: 200 });
      assert.equal((await api.admin('POST', `/admin/webhooks/${e.id}/replay-failed`, { since: new Date(Date.now() + 60_000).toISOString() })).body.replayed, 0, 'since: only newer ones');
      assert.equal((await api.admin('POST', `/admin/webhooks/${e.id}/replay-failed`, {})).body.replayed, 3);
      await runOnce(deps());
      assert.ok((await deliveries(e.id)).every((r) => r.status === 'succeeded'));
      assert.equal((await api.admin('POST', `/admin/webhooks/${e.id}/replay-failed`, {})).body.replayed, 0, 'succeeded deliveries are not sent again');
      assert.equal(await runOnce(deps()), 0);
    } finally {
      hook.answer = () => ({ status: 200 });
    }
  });

  test('replay wins: a result from an attempt that was replayed meanwhile is not recorded', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    await sent(o);
    await forEndpoint(e.id);
    hook.answer = () => ({ status: 500 });
    try {
      const [stale] = await claimDeliveries(deps());
      const rep = await api.admin('POST', `/admin/webhook-deliveries/${stale!.id}/replay`);
      assert.equal(rep.status, 200);
      assert.equal(await deliverOne(deps(), stale!), 'retrying');
      const [row] = await deliveries(e.id);
      assert.deepEqual([row.status, row.attempts, row.last_error], ['pending', 0, null], 'the replay stands');
    } finally {
      hook.answer = () => ({ status: 200 });
    }
  });

  test('ssrf: an endpoint whose host resolves to a private address is never called', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    await sent(o);
    await forEndpoint(e.id);
    const before = hook.received.length;
    for (const address of ['127.0.0.1', '10.0.0.5', '169.254.169.254']) {
      await due(e.id);
      await runOnce(deps({ http: { resolve: async () => [{ address, family: 4 }], ca: hook.cert } }));
      const [row] = await deliveries(e.id);
      assert.match(row.last_error, /private or reserved address/, address);
    }
    assert.equal(hook.received.length, before);
  });

  test('rotation: both secrets sign during the overlap, then only the new one; a second rotation drops the oldest', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    const r = await api.call('POST', `/v1/webhooks/${e.id}/rotate-secret`, { token: o.token });
    assert.equal(r.status, 200);
    api.conforms('rotateWebhookSecret', 200, r.body);
    const hours = (Date.parse(r.body.previous_secret_expires_at) - Date.now()) / 3_600_000;
    assert.ok(hours > 23.9 && hours <= 24, String(hours));
    const fresh = r.body.signing_secret as string;
    await sent(o);
    await forEndpoint(e.id);
    await runOnce(deps());
    let g = at(e.path).at(-1)!;
    assert.equal(g.headers['webhook-signature']!.split(' ').length, 2);
    for (const s of [e.secret, fresh]) new Webhook(s).verify(g.body, g.headers);
    // The overlap is over: only the new secret signs.
    await sql("UPDATE flyttmail.webhook_endpoints SET previous_secret_expires_at = now() - interval '1 second' WHERE id = $1", [e.id]);
    await sent(o);
    await forEndpoint(e.id);
    await runOnce(deps());
    g = at(e.path).at(-1)!;
    assert.equal(g.headers['webhook-signature']!.split(' ').length, 1);
    new Webhook(fresh).verify(g.body, g.headers);
    assert.throws(() => new Webhook(e.secret).verify(g.body, g.headers));
    // Rotating again: the oldest secret is removed from the store.
    const oldest = (await sql('SELECT previous_secret_ref FROM flyttmail.webhook_endpoints WHERE id = $1', [e.id])).rows[0].previous_secret_ref;
    assert.equal((await api.call('POST', `/v1/webhooks/${e.id}/rotate-secret`, { token: o.token })).status, 200);
    await assert.rejects(api.secrets.get(oldest), /not_found/);
  });

  test('disabled and deleted endpoints: waiting deliveries wait while disabled; deleting drops them', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    await sent(o);
    await api.call('PATCH', `/v1/webhooks/${e.id}`, { token: o.token, body: { enabled: false } });
    await sent(o);
    await forEndpoint(e.id);
    assert.equal(await runOnce(deps()), 0, 'nothing goes to a disabled endpoint');
    assert.equal((await deliveries(e.id)).length, 1, 'and nothing new is created for it');
    await api.call('PATCH', `/v1/webhooks/${e.id}`, { token: o.token, body: { enabled: true } });
    assert.equal(await runOnce(deps()), 1, 'the waiting one goes once it is enabled');
    const e2 = await endpoint(o, ['email.sent']);
    await sent(o);
    assert.equal((await deliveries(e2.id)).length, 1);
    await api.call('DELETE', `/v1/webhooks/${e2.id}`, { token: o.token });
    assert.equal((await sql('SELECT count(*)::int AS n FROM flyttmail.webhook_deliveries WHERE endpoint_id = $1', [e2.id])).rows[0].n, 0);
  });

  test('workers: two at once send each delivery once; a stopped worker\'s claim is taken again after the lease', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    await sent(o, { to: Array.from({ length: 12 }, (_, i) => `r${i}@example.org`) });
    await forEndpoint(e.id);
    const counts = await Promise.all([runOnce(deps({ batchSize: 7 })), runOnce(deps({ batchSize: 7 })), runOnce(deps({ batchSize: 7 }))]);
    assert.equal(counts.reduce((a, b) => a + b, 0), 12);
    assert.equal(at(e.path).length, 12);
    assert.equal(new Set(at(e.path).map((g) => g.headers['webhook-id'])).size, 12);

    await sent(o);
    await forEndpoint(e.id);
    const [lost] = await claimDeliveries(deps({ leaseSeconds: 1 }));
    assert.ok(lost, 'claimed, then the worker stops without sending');
    assert.equal((await claimDeliveries(deps())).length, 0, 'held during the lease');
    await new Promise((r) => setTimeout(r, 1200));
    const again = await claimDeliveries(deps());
    assert.deepEqual([again.length, again[0]!.id, again[0]!.attempts], [1, lost.id, 2]);
    assert.equal(await deliverOne(deps(), again[0]!), 'succeeded');
  });

  test('internal errors: a missing secret is not counted as an attempt; a vanished event fails the delivery', async () => {
    const o = await sender();
    const e = await endpoint(o, ['email.sent']);
    await sent(o);
    await forEndpoint(e.id);
    const ref = (await sql('SELECT signing_secret_ref FROM flyttmail.webhook_endpoints WHERE id = $1', [e.id])).rows[0].signing_secret_ref;
    await runOnce(deps({ secrets: { field: async () => { throw new Error(`secret ${ref}: unavailable`); } } }));
    let [row] = await deliveries(e.id);
    assert.deepEqual([row.status, row.attempts, row.last_error], ['pending', 0, 'internal error; retrying']);
    const wait = (row.next_attempt_at.getTime() - Date.now()) / 1000;
    assert.ok(wait > 50 && wait <= 61, String(wait));
    await due(e.id);
    assert.equal(await runOnce(deps()), 1);
    [row] = await deliveries(e.id);
    assert.deepEqual([row.status, row.attempts], ['succeeded', 1], 'it goes once the store answers');
    // The message (and its events) deleted before the first attempt.
    const gone = await sent(o);
    await sql('DELETE FROM flyttmail.messages WHERE id = $1', [gone]);
    await forEndpoint(e.id);
    await runOnce(deps());
    row = (await deliveries(e.id)).find((d) => d.status !== 'succeeded');
    assert.deepEqual([row.status, row.last_error, row.payload], ['failed', 'the event no longer exists', null]);
  });
});
