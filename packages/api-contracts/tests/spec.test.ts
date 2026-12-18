// Contract documents are valid, complete and consistent with the database schema (WP 0.9, AC-2.16).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Resend } from 'resend';
import { CONTRACTS, examples, formatErrors, jsonContent, loadContract, successResponse, type Contract } from '../src/contract.ts';

const resend = await loadContract(CONTRACTS.resend);
const native = await loadContract(CONTRACTS.native);
const schemaSql = readFileSync(fileURLToPath(new URL('../../../database/migrations/0001_initial_schema.sql', import.meta.url)), 'utf8');

/** The values of a `CHECK (<column> IN (...))` constraint in the initial migration. */
function checkValues(column: string, table?: string): string[] {
  const scope = table ? schemaSql.slice(schemaSql.indexOf(`CREATE TABLE ${table} (`)) : schemaSql;
  const m = scope.match(new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)`));
  if (!m) throw new Error(`no CHECK for ${column}`);
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

for (const [name, contract] of [['resend-v1', resend], ['flyttmail-v1', native]] as [string, Contract][]) {
  test(`${name}: every operation has a unique operationId, a JSON 2xx example and documented auth errors`, () => {
    const ids = contract.operations.map((o) => o.id);
    assert.equal(new Set(ids).size, ids.length, 'duplicate operationId');
    for (const o of contract.operations) {
      const { response } = successResponse(o.op);
      assert.ok(jsonContent(response)?.example !== undefined, `${o.id}: 2xx has no JSON example`);
      for (const code of ['401', '403']) assert.ok(o.op.responses[code], `${o.id}: no ${code} response`);
      if (o.op.requestBody) assert.ok(jsonContent(o.op.requestBody)?.example !== undefined, `${o.id}: request has no example`);
    }
  });

  test(`${name}: every error response uses the one Error schema`, () => {
    const errorSchema = contract.api.components.schemas.Error;
    for (const o of contract.operations) {
      for (const [code, res] of Object.entries<any>(o.op.responses)) {
        if (Number(code) < 400) continue;
        assert.equal(jsonContent(res)?.schema, errorSchema, `${o.id} ${code} does not use components.schemas.Error`);
      }
    }
  });

  for (const ex of examples(contract)) {
    test(`${name}: example matches schema: ${ex.label}`, () => {
      assert.notEqual(ex.example, undefined, 'missing example');
      const fn = contract.validator(ex.schema);
      assert.ok(fn(ex.example), formatErrors(fn));
    });
  }
}

test('resend-v1: every operation names the SDK method that calls it, and that method exists in resend@6.48.0', () => {
  const client = new Resend('fm_test_contract') as any;
  for (const o of resend.operations) {
    assert.ok(['yes', 'where-supported', 'native-equivalent'].includes(o.op['x-flyttmail-support']), `${o.id}: x-flyttmail-support`);
    const methods = String(o.op['x-flyttmail-sdk-method'] ?? '').split(' / ');
    assert.ok(methods[0], `${o.id}: x-flyttmail-sdk-method missing`);
    for (const m of methods) {
      const [ns, fn] = m.split('.');
      assert.equal(typeof client[ns]?.[fn], 'function', `${o.id}: SDK has no ${m}`);
    }
  }
});

test('resend-v1: covers every Layer A capability of plan §3.6', () => {
  const ids = new Set(resend.operations.map((o) => o.id));
  const layerA: Record<string, string[]> = {
    'Send email': ['sendEmail'],
    'Retrieve email': ['getEmail', 'listEmails'],
    'Batch email': ['sendBatch'],
    'Schedule email': ['updateEmail'],
    'Cancel scheduled email': ['cancelEmail'],
    'Manage domains': ['createDomain', 'listDomains', 'getDomain', 'updateDomain', 'removeDomain', 'verifyDomain'],
    'Manage API keys': ['createApiKey', 'listApiKeys', 'updateApiKey', 'removeApiKey'],
    'Manage templates': ['createTemplate', 'listTemplates', 'getTemplate', 'updateTemplate', 'removeTemplate', 'publishTemplate'],
    Webhooks: ['createWebhook', 'listWebhooks', 'getWebhook', 'updateWebhook', 'removeWebhook'],
  };
  for (const [capability, ops] of Object.entries(layerA)) for (const id of ops) assert.ok(ids.has(id), `${capability}: ${id} missing`);
  const send = resend.operations.find((o) => o.id === 'sendEmail')!.op;
  assert.ok(send.parameters.some((p: any) => p.in === 'header' && p.name === 'Idempotency-Key'), 'Idempotency: header missing');
  assert.ok(resend.api.webhooks?.emailEvent, 'Webhooks: payloads missing');
  assert.match(resend.api.webhooks.emailEvent.post.description, /Standard Webhooks/, 'Webhooks: signature scheme not documented');
});

test('flyttmail-v1: message, recipient, DNS record and webhook delivery states equal the database CHECK constraints', () => {
  const s = native.api.components.schemas;
  assert.deepEqual([...s.MessageStatus.enum].sort(), checkValues('message_status').sort());
  assert.deepEqual([...s.RecipientStatus.enum].sort(), checkValues('status', 'recipients').sort());
  assert.deepEqual([...s.DnsRecord.properties.purpose.enum].sort(), checkValues('purpose', 'dns_records').sort());
  assert.deepEqual([...s.DnsRecord.properties.type.enum].sort(), checkValues('record_type', 'dns_records').sort());
  assert.deepEqual([...s.Domain.properties.status.enum].sort(), checkValues('verification_status', 'domains').sort());
  assert.deepEqual([...s.WebhookDelivery.properties.status.enum].sort(), checkValues('status', 'webhook_deliveries').sort());
  assert.deepEqual([...s.Stream.enum].sort(), checkValues('stream', 'messages').filter((x) => x !== 'system').sort());
});

test('flyttmail-v1: send acknowledges with 202 and state accepted (plan §3.4)', () => {
  for (const id of ['sendEmail', 'sendBatch']) {
    const op = native.operations.find((o) => o.id === id)!.op;
    assert.ok(op.responses['202'], `${id}: no 202`);
  }
  const ex = jsonContent(native.operations.find((o) => o.id === 'sendEmail')!.op.responses['202'])!.example;
  assert.equal(ex.status, 'accepted');
});

test('neither contract stores or returns a secret it should not: list and get responses carry no token or secret', () => {
  for (const contract of [resend, native]) {
    for (const o of contract.operations) {
      if (o.method !== 'get' || o.id === 'getWebhook') continue; // Resend's GET /webhooks/{id} returns the secret by design.
      const text = JSON.stringify(jsonContent(successResponse(o.op).response)?.schema ?? {});
      assert.doesNotMatch(text, /"(token|signing_secret|key_hash)"/, `${o.id} exposes a secret field`);
    }
  }
});
