// Generated contract tests for the native /v1 API (WP 0.9, AC-2.16).
//
// For every operation: the documented example request conforms to the contract when sent over HTTP, and the
// mock answers with the documented example. When the NestJS API exists (WP 1.x/2.x), the same generated
// requests run against it instead of the mock; the mock keeps the tests meaningful until then.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { Webhook } from 'standardwebhooks';
import { CONTRACTS, jsonContent, loadContract, startMockServer, successResponse, type MockServer } from '../src/contract.ts';

const contract = await loadContract(CONTRACTS.native);
let mock: MockServer;
before(async () => {
  mock = await startMockServer(contract);
});
after(() => mock.close());

const SAMPLE_PATH_VALUES: Record<string, string> = { id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794', delivery_id: '6a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d', email: 'do-not-mail@acme.example' };

for (const operation of contract.operations) {
  test(`${operation.method.toUpperCase()} ${operation.path} (${operation.id}): example request conforms and gets the example response`, async () => {
    const path = operation.path.replace(/\{([^}]+)\}/g, (_, name: string) => encodeURIComponent(SAMPLE_PATH_VALUES[name]));
    const body = jsonContent(operation.op.requestBody)?.example;
    const headers: Record<string, string> = { authorization: 'Bearer fm_test_contract_suite' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (operation.op.parameters.some((p: any) => p.name === 'Idempotency-Key')) headers['idempotency-key'] = randomUUID();
    const seen = mock.requests.length;
    const res = await fetch(`${mock.url}${path}`, { method: operation.method.toUpperCase(), headers, body: body === undefined ? undefined : JSON.stringify(body) });
    assert.deepEqual(mock.requests[seen].violations, []);
    assert.equal(mock.requests[seen].operationId, operation.id);
    const expected = successResponse(operation.op);
    assert.equal(res.status, expected.status);
    assert.deepEqual(await res.json(), jsonContent(expected.response)!.example);
  });
}

test('native webhook: a delivery signed as documented passes the Standard Webhooks reference library', () => {
  const create = contract.operations.find((o) => o.id === 'createWebhook')!;
  const secret = jsonContent(create.op.responses['201'])!.example.signing_secret as string;
  const event = jsonContent(contract.api.webhooks.event.post.requestBody)!.example;
  const body = JSON.stringify(event);
  const ts = Math.floor(Date.now() / 1000);
  const key = Buffer.from(secret.slice('whsec_'.length), 'base64');
  const signature = `v1,${createHmac('sha256', key).update(`${event.id}.${ts}.${body}`).digest('base64')}`;
  const verified = new Webhook(secret).verify(body, { 'webhook-id': event.id, 'webhook-timestamp': String(ts), 'webhook-signature': signature });
  assert.deepEqual(verified, event);
});

test('native errors: every documented error example carries code, message and request_id', () => {
  for (const operation of contract.operations) {
    for (const [code, res] of Object.entries<any>(operation.op.responses)) {
      if (Number(code) < 400) continue;
      const ex = jsonContent(res)!.example;
      assert.ok(ex.error.code && ex.error.message && ex.error.request_id, `${operation.id} ${code}`);
    }
  }
});
