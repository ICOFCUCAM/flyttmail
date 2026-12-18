// WP 1.1 on PostgreSQL: accounts, API keys, authentication, rate limits and quotas, against the contract.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { skip, startApi, type Api } from './helpers.ts';
import { QuotaService } from '../src/quota/quota.service.ts';
import { Database } from '../src/database.ts';
import { ApiError } from '../src/common/errors.ts';

describe('FlyttMail API (WP 1.1)', { skip }, () => {
  let api: Api;
  before(async () => {
    api = await startApi();
  });
  after(async () => {
    await api?.close();
  });

  test('health, request ids and the error shape', async () => {
    const h = await api.call('GET', '/health');
    assert.deepEqual([h.status, h.body], [200, { status: 'ok' }]);
    assert.match(String(h.headers['x-request-id']), /^req_[A-Za-z0-9_-]{12}$/);
    const missing = await api.call('GET', '/v1/nothing-here');
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, 'not_found');
    assert.equal(missing.body.error.request_id, missing.headers['x-request-id'], 'the error names its request');
    const ids = new Set(await Promise.all([1, 2, 3].map(async () => (await api.call('GET', '/health')).headers['x-request-id'])));
    assert.equal(ids.size, 3);
    const spoofed = await api.call('GET', '/health', { headers: { 'x-request-id': 'req_attacker' } });
    assert.notEqual(spoofed.headers['x-request-id'], 'req_attacker', 'clients cannot choose the request id');
  });

  test('authentication: no key, a malformed or unknown key, the admin token as an API key', async () => {
    for (const token of [undefined, 'nonsense', 'fm_test_0000aaaa_unknownunknownunknown', 'test-admin-token-0123456789abcdef0123']) {
      const r = await api.call('GET', '/v1/api-keys', { token });
      assert.equal(r.status, 401, String(token));
      api.conforms('listApiKeys', 401, r.body);
      assert.equal(r.body.error.code, 'unauthenticated');
    }
  });

  test('operator provisioning: admin token required; a new organization gets a working key', async () => {
    assert.equal((await api.call('POST', '/admin/organizations', { body: { name: 'X' } })).status, 401);
    assert.equal((await api.call('POST', '/admin/organizations', { token: 'wrong-admin-token-0123456789abcdef0', body: { name: 'X' } })).status, 401);
    assert.equal((await api.admin('POST', '/admin/organizations', { name: 'X', plan: 'platinum' })).status, 422);
    assert.equal((await api.admin('POST', '/admin/organizations', { name: '' })).status, 422);
    const r = await api.admin('POST', '/admin/organizations', { name: 'Acme AB', plan: 'developer' });
    assert.equal(r.status, 201);
    assert.match(r.body.api_key.token, /^fm_test_[0-9a-f]{8}_/);
    assert.equal(r.body.api_key.prefix, r.body.api_key.token.split('_').slice(0, 3).join('_'));
    assert.deepEqual([r.body.organization.plan, r.body.organization.status, r.body.api_key.permission], ['developer', 'active', 'full']);
    const account = await api.call('GET', '/v1/account', { token: r.body.api_key.token });
    assert.equal(account.status, 200);
    assert.equal(account.body.id, r.body.organization.id);
    // Only the hash is stored.
    const stored = await api.harness.service.query('SELECT key_hash FROM flyttmail.api_keys WHERE id = $1', [r.body.api_key.id]);
    assert.notEqual(stored.rows[0].key_hash, r.body.api_key.token);
    assert.match(stored.rows[0].key_hash, /^[0-9a-f]{64}$/);
  });

  test('API keys: create, list, use, revoke (contract shapes)', async () => {
    const o = await api.org();
    const created = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'Production', permission: 'sending' } });
    assert.equal(created.status, 201);
    api.conforms('createApiKey', 201, created.body);
    assert.deepEqual([created.body.permission, created.body.status, created.body.domain_id, created.body.last_used_at], ['sending', 'active', null, null]);

    const list = await api.call('GET', '/v1/api-keys', { token: o.token });
    assert.equal(list.status, 200);
    api.conforms('listApiKeys', 200, list.body);
    assert.deepEqual(list.body.data.map((k: { name: string }) => k.name), ['Production', 'Default key'], 'newest first');
    assert.ok(list.body.data.every((k: object) => !('token' in k)), 'tokens are never listed');

    // The sending key works for sending only (emails:send); key management needs full access.
    const asSender = await api.call('GET', '/v1/api-keys', { token: created.body.token });
    assert.equal(asSender.status, 403);
    api.conforms('listApiKeys', 403, asSender.body);
    assert.deepEqual(asSender.body.error.details, [{ reason_code: 'scope_required', message: 'This request needs the full_access permission' }]);

    const self = await api.call('DELETE', `/v1/api-keys/${o.keyId}`, { token: o.token });
    assert.equal(self.status, 409);
    api.conforms('revokeApiKey', 409, self.body);
    assert.equal(self.body.error.code, 'invalid_state');

    const revoked = await api.call('DELETE', `/v1/api-keys/${created.body.id}`, { token: o.token });
    assert.equal(revoked.status, 200);
    api.conforms('revokeApiKey', 200, revoked.body);
    assert.deepEqual(revoked.body, { object: 'api_key', id: created.body.id, deleted: true });
    assert.equal((await api.call('GET', '/v1/account', { token: created.body.token })).status, 401, 'a revoked key stops working at once');
    assert.equal((await api.call('DELETE', `/v1/api-keys/${created.body.id}`, { token: o.token })).status, 404, 'already revoked');
    const gone = await api.call('DELETE', '/v1/api-keys/not-a-uuid', { token: o.token });
    assert.equal(gone.status, 404);
    api.conforms('revokeApiKey', 404, gone.body);

    const events = await api.harness.service.query("SELECT type FROM flyttmail.security_events WHERE organization_id = $1 AND type LIKE 'api_key.%' ORDER BY created_at", [o.id]);
    assert.deepEqual(events.rows.map((e) => e.type), ['api_key.created', 'api_key.created', 'api_key.revoked']);
  });

  test('API keys: validation follows the contract (unknown fields, bad values, bad JSON)', async () => {
    const o = await api.org();
    const cases: [unknown, string][] = [
      [{ name: 'x', admin: true }, 'admin'],
      [{}, 'name'],
      [{ name: 'x'.repeat(101) }, 'name'],
      [{ name: 'x', permission: 'root' }, 'permission'],
      [{ name: 'x', domain_id: 'acme.example' }, 'domain_id'],
      [{ name: 'x', expires_at: '2020-01-01T00:00:00Z' }, 'expires_at'],
      [{ name: 'x', expires_at: 'tomorrow' }, 'expires_at'],
      [{ name: 'x', domain_id: '4dd369bc-aa82-4ff3-97de-514ae3000ee0' }, 'domain_id'], // no such domain
      [['name'], '(body)'],
    ];
    for (const [body, field] of cases) {
      const r = await api.call('POST', '/v1/api-keys', { token: o.token, body });
      assert.equal(r.status, 422, JSON.stringify(body));
      api.conforms('createApiKey', 422, r.body);
      assert.equal(r.body.error.code, 'validation_failed');
      assert.ok(r.body.error.details.some((d: { field: string }) => d.field === field), `${JSON.stringify(body)} → ${JSON.stringify(r.body.error.details)}`);
    }
    const bad = await api.call('POST', '/v1/api-keys', { token: o.token, raw: '{"name": ' });
    assert.deepEqual([bad.status, bad.body.error.code], [400, 'bad_request']);
    const big = await api.call('POST', '/v1/api-keys', { token: o.token, raw: JSON.stringify({ name: 'x'.repeat(17 * 1024 * 1024) }) });
    assert.deepEqual([big.status, big.body.error.code], [413, 'payload_too_large']);
    const later = new Date(Date.now() + 86_400_000).toISOString();
    const ok = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'Expiring', expires_at: later } });
    assert.equal(ok.status, 201);
    assert.equal(new Date(ok.body.expires_at).toISOString(), later);
  });

  test('tenant isolation through the API: another organization\'s keys are invisible (404, never 403)', async () => {
    const a = await api.org('business', 'Alpha');
    const b = await api.org('business', 'Beta');
    const aKey = (await api.call('POST', '/v1/api-keys', { token: a.token, body: { name: 'Alpha extra' } })).body;
    const bList = await api.call('GET', '/v1/api-keys', { token: b.token });
    assert.deepEqual(bList.body.data.map((k: { id: string }) => k.id), [b.keyId]);
    const steal = await api.call('DELETE', `/v1/api-keys/${aKey.id}`, { token: b.token });
    assert.equal(steal.status, 404);
    assert.equal((await api.call('GET', '/v1/account', { token: aKey.token })).status, 200, 'still works');
    assert.equal((await api.call('GET', `/v1/api-keys?after=${aKey.id}`, { token: b.token })).status, 422, 'a cursor from another organization is unknown');
    // The organization comes from the key, never from the request.
    const acc = await api.call('GET', `/v1/account?organization_id=${a.id}`, { token: b.token, headers: { 'x-organization-id': a.id } });
    assert.equal(acc.body.id, b.id);
  });

  test('API keys: paging with limit, after and before', async () => {
    const o = await api.org();
    for (let i = 1; i <= 4; i++) assert.equal((await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: `k${i}` } })).status, 201);
    const names = (r: { body: { data: { name: string }[] } }) => r.body.data.map((k) => k.name);
    const p1 = await api.call('GET', '/v1/api-keys?limit=2', { token: o.token });
    assert.deepEqual([names(p1), p1.body.has_more], [['k4', 'k3'], true]);
    const p2 = await api.call('GET', `/v1/api-keys?limit=2&after=${p1.body.data[1].id}`, { token: o.token });
    assert.deepEqual([names(p2), p2.body.has_more], [['k2', 'k1'], true]);
    const p3 = await api.call('GET', `/v1/api-keys?limit=2&after=${p2.body.data[1].id}`, { token: o.token });
    assert.deepEqual([names(p3), p3.body.has_more], [['Default key'], false]);
    const back = await api.call('GET', `/v1/api-keys?limit=2&before=${p2.body.data[0].id}`, { token: o.token });
    assert.deepEqual([names(back), back.body.has_more], [['k4', 'k3'], false]);
    for (const q of ['limit=0', 'limit=101', 'limit=x', 'after=abc', `after=${p1.body.data[0].id}&before=${p1.body.data[1].id}`]) {
      const r = await api.call('GET', `/v1/api-keys?${q}`, { token: o.token });
      assert.equal(r.status, 422, q);
    }
  });

  test('account: plan limits and usage (contract shape)', async () => {
    const o = await api.org('free');
    const r = await api.call('GET', '/v1/account', { token: o.token });
    assert.equal(r.status, 200);
    api.conforms('getAccount', 200, r.body);
    assert.deepEqual(r.body.limits, { emails_per_month: 3000, emails_per_day: 100, requests_per_second: 2, domains: 1 });
    assert.deepEqual(r.body.usage, { emails_this_month: 0, emails_today: 0 });
    const ent = await api.call('GET', '/v1/account', { token: (await api.org('enterprise')).token });
    assert.deepEqual(ent.body.limits, { emails_per_month: null, emails_per_day: null, requests_per_second: 100, domains: null });
  });

  test('rate limit: the plan\'s requests per second, per key, with Retry-After', async () => {
    const o = await api.org('free'); // 2 per second
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await api.call('GET', '/v1/account', { token: o.token }));
    assert.deepEqual(results.map((r) => r.status), [200, 200, 429]);
    api.conforms('getAccount', 429, results[2].body);
    assert.equal(results[2].body.error.code, 'rate_limited');
    assert.equal(results[2].headers['retry-after'], '1');
    // Another key of another organization is not affected.
    assert.equal((await api.call('GET', '/v1/account', { token: (await api.org('free')).token })).status, 200);
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal((await api.call('GET', '/v1/account', { token: o.token })).status, 200, 'refilled');
  });

  test('organization status: suspended reads but cannot write; closed is locked out; events recorded', async () => {
    const o = await api.org();
    const s = await api.admin('PATCH', `/admin/organizations/${o.id}`, { status: 'suspended', reason: 'spam_complaints' });
    assert.deepEqual([s.status, s.body.status, s.body.suspended_reason], [200, 'suspended', 'spam_complaints']);
    assert.equal((await api.call('GET', '/v1/account', { token: o.token })).body.status, 'suspended');
    const w = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'x' } });
    assert.equal(w.status, 403);
    api.conforms('createApiKey', 403, w.body);
    assert.deepEqual(w.body.error.details, [{ reason_code: 'organization_suspended', message: 'The organization is suspended; read requests still work' }]);
    assert.equal((await api.admin('PATCH', `/admin/organizations/${o.id}`, { status: 'active' })).body.suspended_reason, null);
    assert.equal((await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'x' } })).status, 201);
    await api.admin('PATCH', `/admin/organizations/${o.id}`, { status: 'closed' });
    assert.equal((await api.call('GET', '/v1/account', { token: o.token })).status, 401);
    const ev = await api.harness.service.query("SELECT type, severity FROM flyttmail.security_events WHERE organization_id = $1 AND type LIKE 'organization.%' ORDER BY created_at", [o.id]);
    assert.deepEqual(ev.rows.map((e) => `${e.type}/${e.severity}`), ['organization.suspended/critical', 'organization.reinstated/info', 'organization.closed/critical']);
    assert.equal((await api.admin('PATCH', `/admin/organizations/${o.id}`, { plan: 'gold' })).status, 422);
    assert.equal((await api.admin('PATCH', '/admin/organizations/4dd369bc-aa82-4ff3-97de-514ae3000ee0', { status: 'active' })).status, 404);
  });

  test('keys that expire or are suspended stop working; a past suspension lifts', async () => {
    const o = await api.org();
    const k = (await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'temp' } })).body;
    await api.harness.service.query("UPDATE flyttmail.api_keys SET expires_at = now() - interval '1 second' WHERE id = $1", [k.id]);
    assert.equal((await api.call('GET', '/v1/account', { token: k.token })).status, 401, 'expired');
    const k2 = (await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'temp2' } })).body;
    await api.harness.service.query("UPDATE flyttmail.api_keys SET status = 'suspended', suspended_until = now() + interval '1 hour' WHERE id = $1", [k2.id]);
    assert.equal((await api.call('GET', '/v1/account', { token: k2.token })).status, 401, 'suspended');
    await api.harness.service.query("UPDATE flyttmail.api_keys SET suspended_until = now() - interval '1 second' WHERE id = $1", [k2.id]);
    assert.equal((await api.call('GET', '/v1/account', { token: k2.token })).status, 200, 'suspension over');
    const listed = (await api.call('GET', '/v1/api-keys', { token: o.token })).body.data.find((x: { id: string }) => x.id === k2.id);
    assert.equal(listed.status, 'active');
    assert.ok(listed.last_used_at, 'last use recorded');
  });

  test('quotas: concurrent reservations never exceed the daily limit; the monthly limit; release', async () => {
    const quota = api.app.get(QuotaService);
    const db = api.app.get(Database);
    const o = await api.org('free'); // 100 per day
    const results = await Promise.allSettled(Array.from({ length: 130 }, () => db.tenant(o.id, (c) => quota.reserve(c, o.id, 1))));
    const ok = results.filter((r) => r.status === 'fulfilled').length;
    const refused = results.filter((r) => r.status === 'rejected').map((r) => (r as PromiseRejectedResult).reason as ApiError);
    assert.equal(ok, 100, 'exactly the daily limit, under concurrency');
    assert.ok(refused.every((e) => e instanceof ApiError && e.code === 'quota_exceeded' && Number(e.headers['retry-after']) > 0));
    assert.deepEqual((refused[0].details as object[])[0], { reason_code: 'daily_quota', message: '100 of 100 emails used today' });
    assert.deepEqual(await quota.usage(o.id), { emailsToday: 100, emailsThisMonth: 100 });
    await db.tenant(o.id, (c) => quota.release(c, o.id, 30));
    assert.equal((await api.call('GET', '/v1/account', { token: o.token })).body.usage.emails_today, 70);
    // A refused reservation inside a send's transaction leaves nothing behind.
    await assert.rejects(db.tenant(o.id, (c) => quota.reserve(c, o.id, 31)), /Daily sending quota/);
    assert.equal((await quota.usage(o.id)).emailsToday, 70);

    await api.harness.service.query("INSERT INTO flyttmail.plans (id, name, monthly_emails, daily_emails, rate_per_second) VALUES ('test_tiny', 'Tiny', 5, NULL, 5)");
    const t = await api.org('test_tiny');
    await db.tenant(t.id, (c) => quota.reserve(c, t.id, 5));
    await assert.rejects(db.tenant(t.id, (c) => quota.reserve(c, t.id, 1)), (e: ApiError) => e.code === 'quota_exceeded' && (e.details as { reason_code: string }[])[0].reason_code === 'monthly_quota');
    // Another organization's usage is its own.
    assert.deepEqual(await quota.usage(t.id), { emailsToday: 5, emailsThisMonth: 5 });
  });
});
