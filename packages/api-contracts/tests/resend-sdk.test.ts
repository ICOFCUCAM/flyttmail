// The official Resend Node.js SDK (resend@6.48.0, decision D-10) against the /api/resend/v1 contract (WP 0.9).
//
// The SDK runs unchanged; only `baseUrl` and the API key differ (AC-2.04). A mock server generated from
// resend-v1.yaml checks every request the SDK makes against the contract and answers with the contract's
// examples. This proves the contract describes what the SDK sends and accepts what the contract returns. It does
// not prove that Resend itself behaves this way: that is the reference run of WP 2.7 (onboarding item A-09).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Resend } from 'resend';
import { CONTRACTS, jsonContent, loadContract, startMockServer, successResponse, type MockServer } from '../src/contract.ts';

const contract = await loadContract(CONTRACTS.resend);
let mock: MockServer;
let client: Resend;

before(async () => {
  mock = await startMockServer(contract);
  client = new Resend('fm_test_contract_suite', { baseUrl: mock.url });
});
after(() => mock.close());

const EMAIL = '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794';
const DOMAIN = '4dd369bc-aa82-4ff3-97de-514ae3000ee0';
const KEY = 'dacf4072-4119-4d88-932f-6202748ac7c8';
const TEMPLATE = '34a080c9-b17d-4187-ad80-5af20266e535';
const WEBHOOK = '4e3ac2b4-0b6c-4f7e-9c51-1d6f6f7d2a11';
const sender = 'Acme <onboarding@acme.example>';

// One SDK call per contract operation. The coverage test below fails if an operation has no call.
const calls: Record<string, () => Promise<{ data: unknown; error: unknown }>> = {
  sendEmail: () =>
    client.emails.send(
      {
        from: sender,
        to: ['delivered@acme.example'],
        cc: 'cc@acme.example',
        replyTo: 'support@acme.example',
        subject: 'Hello world',
        html: '<p>It works</p>',
        text: 'It works',
        headers: { 'X-Entity-Ref-ID': '123' },
        tags: [{ name: 'category', value: 'confirm_email' }],
        attachments: [{ filename: 'a.txt', content: Buffer.from('hello') }],
        scheduledAt: 'in 1 hour',
      },
      { idempotencyKey: 'welcome-user-123' },
    ),
  listEmails: () => client.emails.list({ limit: 10 }),
  getEmail: () => client.emails.get(EMAIL),
  updateEmail: () => client.emails.update({ id: EMAIL, scheduledAt: '2026-12-19T09:00:00.000Z' }),
  cancelEmail: () => client.emails.cancel(EMAIL),
  sendBatch: () =>
    client.batch.send(
      [
        { from: sender, to: ['foo@acme.example'], subject: 'Hello', html: '<p>One</p>' },
        { from: sender, to: ['bar@acme.example'], subject: 'Hello', text: 'Two' },
      ],
      { idempotencyKey: 'batch-1', batchValidation: 'permissive' },
    ),
  createDomain: () => client.domains.create({ name: 'acme.example', region: 'eu-west-1', openTracking: false }),
  listDomains: () => client.domains.list(),
  getDomain: () => client.domains.get(DOMAIN),
  updateDomain: () => client.domains.update({ id: DOMAIN, openTracking: false, clickTracking: true, tls: 'enforced' }),
  removeDomain: () => client.domains.remove(DOMAIN),
  verifyDomain: () => client.domains.verify(DOMAIN),
  createApiKey: () => client.apiKeys.create({ name: 'Production', permission: 'sending_access', domain_id: DOMAIN }),
  listApiKeys: () => client.apiKeys.list({ limit: 5 }),
  updateApiKey: () => client.apiKeys.update(KEY, { name: 'Production (EU)' }),
  removeApiKey: () => client.apiKeys.remove(KEY),
  createTemplate: async () =>
    await client.templates.create({
      name: 'welcome',
      subject: 'Welcome, {{{NAME}}}',
      html: '<p>Hi {{{NAME}}}</p>',
      variables: [{ key: 'NAME', type: 'string', fallbackValue: 'there' }],
    }),
  listTemplates: () => client.templates.list(),
  getTemplate: () => client.templates.get(TEMPLATE),
  updateTemplate: () => client.templates.update(TEMPLATE, { subject: 'Welcome aboard, {{{NAME}}}' } as any),
  removeTemplate: () => client.templates.remove(TEMPLATE),
  publishTemplate: () => client.templates.publish(TEMPLATE),
  duplicateTemplate: async () => await client.templates.duplicate(TEMPLATE),
  createWebhook: () => client.webhooks.create({ endpoint: 'https://hooks.acme.example/flyttmail', events: ['email.delivered', 'email.bounced'] }),
  listWebhooks: () => client.webhooks.list(),
  getWebhook: () => client.webhooks.get(WEBHOOK),
  updateWebhook: () => client.webhooks.update(WEBHOOK, { status: 'disabled' }),
  removeWebhook: () => client.webhooks.remove(WEBHOOK),
  rotateWebhookSigningSecret: () => client.webhooks.rotateSigningSecret(WEBHOOK),
};

test('every operation in resend-v1.yaml is exercised through the SDK', () => {
  assert.deepEqual(Object.keys(calls).sort(), contract.operations.map((o) => o.id).sort());
});

for (const operation of contract.operations) {
  test(`SDK ${operation.op['x-flyttmail-sdk-method']} → ${operation.method.toUpperCase()} ${operation.path} conforms`, async () => {
    const seen = mock.requests.length;
    const result = await calls[operation.id]();
    const reqs = mock.requests.slice(seen);
    assert.equal(reqs.length, 1, 'expected exactly one HTTP request');
    assert.equal(reqs[0].operationId, operation.id, `SDK hit ${reqs[0].method} ${reqs[0].path}`);
    assert.deepEqual(reqs[0].violations, [], 'request violates the contract');
    assert.equal(result.error, null, `SDK reported an error: ${JSON.stringify(result.error)}`);
    assert.deepEqual(result.data, jsonContent(successResponse(operation.op).response)!.example);
  });
}

test('Idempotency-Key and x-batch-validation reach the server unchanged', async () => {
  const seen = mock.requests.length;
  await calls.sendEmail();
  await calls.sendBatch();
  const [send, batch] = mock.requests.slice(seen);
  assert.equal(send.headers['idempotency-key'], 'welcome-user-123');
  assert.equal(batch.headers['idempotency-key'], 'batch-1');
  assert.equal(batch.headers['x-batch-validation'], 'permissive');
  assert.equal(send.headers.authorization, 'Bearer fm_test_contract_suite');
});

test('the SDK sends attachments as base64 content, which the contract accepts', async () => {
  const seen = mock.requests.length;
  await calls.sendEmail();
  const body = mock.requests[seen].body as any;
  assert.equal(body.attachments[0].content, Buffer.from('hello').toString('base64'));
});

// Error shapes: for each documented error status, the SDK must hand the body back unchanged as `error`.
for (const operation of contract.operations) {
  for (const code of Object.keys(operation.op.responses).filter((c) => Number(c) >= 400)) {
    test(`SDK surfaces ${operation.id} ${code} as { data: null, error } unchanged`, async () => {
      mock.failNext(Number(code));
      const result = await calls[operation.id]();
      assert.equal(result.data, null);
      assert.deepEqual(result.error, jsonContent(operation.op.responses[code])!.example);
    });
  }
}

// Webhook signatures: FlyttMail signs as documented in resend-v1.yaml; the SDK's own verify() must accept it.
function sign(secret: string, id: string, timestamp: number, body: string): string {
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  return `v1,${createHmac('sha256', key).update(`${id}.${timestamp}.${body}`).digest('base64')}`;
}

const secret = jsonContent(contract.operations.find((o) => o.id === 'createWebhook')!.op.responses['200'])!.example.signing_secret as string;
const newSecret = jsonContent(contract.operations.find((o) => o.id === 'rotateWebhookSigningSecret')!.op.responses['200'])!.example.signing_secret as string;

for (const name of Object.keys(contract.api.webhooks)) {
  test(`webhook ${name}: a payload signed as documented passes resend.webhooks.verify()`, () => {
    const body = JSON.stringify(jsonContent(contract.api.webhooks[name].post.requestBody)!.example);
    const id = randomUUID();
    const ts = Math.floor(Date.now() / 1000);
    const parsed = client.webhooks.verify({ payload: body, headers: { id, timestamp: String(ts), signature: sign(secret, id, ts, body) }, webhookSecret: secret });
    assert.deepEqual(parsed, JSON.parse(body));
  });
}

test('webhook signature: a changed body, a wrong secret or a stale timestamp is rejected', () => {
  const body = JSON.stringify(jsonContent(contract.api.webhooks.emailEvent.post.requestBody)!.example);
  const id = randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const verify = (payload: string, signature: string, ts = now) =>
    client.webhooks.verify({ payload, headers: { id, timestamp: String(ts), signature }, webhookSecret: secret });
  assert.throws(() => verify(body.replace('delivered', 'bounced'), sign(secret, id, now, body)));
  assert.throws(() => verify(body, sign(newSecret, id, now, body)));
  assert.throws(() => verify(body, sign(secret, id, now - 600, body), now - 600));
});

test('webhook signature during rotation: two space-separated signatures; receivers on either secret accept', () => {
  const body = JSON.stringify(jsonContent(contract.api.webhooks.emailEvent.post.requestBody)!.example);
  const id = randomUUID();
  const ts = Math.floor(Date.now() / 1000);
  const both = `${sign(secret, id, ts, body)} ${sign(newSecret, id, ts, body)}`;
  assert.match(both, new RegExp(contract.api.components.parameters.WebhookSignature.schema.pattern));
  for (const s of [secret, newSecret]) {
    assert.deepEqual(client.webhooks.verify({ payload: body, headers: { id, timestamp: String(ts), signature: both }, webhookSecret: s }), JSON.parse(body));
  }
});

test('self-check: the mock server rejects requests that break the contract', async () => {
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${mock.url}${path}`, { method: 'POST', headers: { authorization: 'Bearer fm_test', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const cases: [string, Promise<Response>, RegExp][] = [
    ['unknown field', post('/emails', { from: sender, to: 'a@acme.example', subject: 's', html: 'h', reply: 'x' }), /additional properties/],
    ['no content', post('/emails', { from: sender, to: 'a@acme.example', subject: 's' }), /html|template/],
    ['camelCase field', post('/emails', { from: sender, to: 'a@acme.example', subject: 's', html: 'h', replyTo: 'x@acme.example' }), /additional properties/],
    ['batch of 101', post('/emails/batch', Array.from({ length: 101 }, () => ({ from: sender, to: 'a@acme.example', subject: 's', html: 'h' }))), /more than 100/],
    ['bad batch header', post('/emails/batch', [{ from: sender, to: 'a@acme.example', subject: 's', html: 'h' }], { 'x-batch-validation': 'lenient' }), /x-batch-validation/],
    ['no auth', fetch(`${mock.url}/emails/${EMAIL}`), /authorization/],
    ['bad id', fetch(`${mock.url}/domains/not-a-uuid`, { headers: { authorization: 'Bearer fm_test' } }), /path parameter id/],
    ['undocumented route', fetch(`${mock.url}/broadcasts`, { headers: { authorization: 'Bearer fm_test' } }), /no operation/],
  ];
  for (const [label, pending, expected] of cases) {
    const res = await pending;
    assert.ok(res.status === 400 || res.status === 404, `${label}: got ${res.status}`);
    assert.match(JSON.stringify(await res.json()), expected, label);
  }
});
