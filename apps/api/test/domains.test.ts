// Sending domains (WP 1.2): the contract's domain operations, the DKIM key in the secret store, the DNS check (on
// request and by the scheduler), what a check changes for sending, domain webhooks, and deletion.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { dkimVerify } from 'mailauth/lib/dkim/verify.js';
import { jsonContent } from '@flyttmail/api-contracts';
import { LocalContentStore } from '@flyttmail/content-store';
import { checkDueDomains } from '@flyttmail/domains';
import { deliverMessage, type AttemptResult, type Envelope, type Transport } from '@flyttmail/delivery-worker';
import { buildPayload } from '@flyttmail/webhook-worker';
import { skip, startApi, type Api } from './helpers.ts';

describe('FlyttMail sending domains (WP 1.2)', { skip }, () => {
  let api: Api;
  before(async () => {
    api = await startApi();
  });
  after(async () => {
    await api?.close();
  });

  const sql = (text: string, params: unknown[] = []) => api.harness.service.query(text, params);
  const create = async (token: string, body: unknown) => api.call('POST', '/v1/domains', { token, body });
  async function domain(o: { token: string }, name = `d${randomUUID().slice(0, 8)}.example`) {
    const r = await create(o.token, { name });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    api.conforms('createDomain', 201, r.body);
    return r.body as { id: string; name: string; records: { purpose: string; type: string; name: string; value: string; priority?: number; status: string; required: boolean }[] };
  }
  const verify = async (o: { token: string }, id: string) => {
    const r = await api.call('POST', `/v1/domains/${id}/verify`, { token: o.token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    api.conforms('verifyDomain', 200, r.body);
    return r.body;
  };
  const send = (o: { token: string }, from: string) => api.call('POST', '/v1/emails', { token: o.token, body: { from, to: 'ada@example.org', subject: 'Hi', text: 'Hello' } });
  const deliveries = async (orgId: string) => (await sql('SELECT event_type, event_id FROM flyttmail.webhook_deliveries WHERE organization_id = $1 ORDER BY created_at, event_type', [orgId])).rows;
  /** A relay that accepts everyone and keeps what it was given. */
  function relay() {
    const got: { raw: Buffer; env: Envelope }[] = [];
    const t: Transport = {
      name: 'smtp',
      async send(raw, env): Promise<AttemptResult> {
        got.push({ raw: Buffer.from(raw), env });
        return { outcome: 'answered', stage: 'final_reply', recipients: env.to.map((email) => ({ email, outcome: 'accepted' as const, response: '250 ok' })), response: '250 ok', code: '250', providerMessageId: null };
      },
    };
    return { t, got };
  }
  const deliver = (orgId: string, id: string, t: Transport) =>
    deliverMessage({ pool: api.harness.service, store: new LocalContentStore(api.contentDir), secrets: api.secrets, transports: [t], random: () => 0.5 }, { organization_id: orgId, message_id: id });

  test('create: the records to publish, the DKIM key in the secret store only, list, get and paging', async () => {
    const o = await api.org();
    const d = await domain(o, 'Mail.Acme.Example.');
    assert.equal(d.name, 'mail.acme.example');
    assert.deepEqual(d.records.map((r) => [r.purpose, r.type, r.name, r.required, r.status]), [
      ['dkim', 'TXT', d.records[0]!.name, true, 'pending'],
      ['spf', 'TXT', 'bounces.mail.acme.example', true, 'pending'],
      ['return_path', 'MX', 'bounces.mail.acme.example', true, 'pending'],
      ['dmarc', 'TXT', '_dmarc.mail.acme.example', false, 'pending'],
    ]);
    assert.match(d.records[0]!.name, /^fm\d{6}[0-9a-f]{4}\._domainkey\.mail\.acme\.example$/);
    assert.equal(d.records[1]!.value, 'v=spf1 include:_spf.mail.flyttmail.test ~all');
    assert.deepEqual([d.records[2]!.value, d.records[2]!.priority], ['mta1.mail.flyttmail.test', 10]);
    const row = (await sql('SELECT * FROM flyttmail.domains WHERE id = $1', [d.id])).rows[0];
    assert.match(row.dkim_private_key_ref, new RegExp(`^local:dkim/${o.id}/mail\\.acme\\.example/${row.dkim_selector}-[0-9a-f]{8}$`));
    const pem = await api.secrets.field(row.dkim_private_key_ref, 'private_key');
    // The stored private key is the one whose public half is published.
    const pub = createPublicKey(createPrivateKey(pem)).export({ type: 'spki', format: 'der' }).toString('base64');
    assert.equal(d.records[0]!.value, `v=DKIM1; k=rsa; p=${pub}`);
    assert.ok(!JSON.stringify((await sql('SELECT * FROM flyttmail.domains WHERE id = $1', [d.id])).rows).includes('PRIVATE KEY'), 'no private key in the database');
    assert.equal((await sql("SELECT count(*)::int AS n FROM flyttmail.security_events WHERE organization_id = $1 AND type = 'domain.created'", [o.id])).rows[0].n, 1);
    // A chosen return-path subdomain.
    const r2 = await create(o.token, { name: 'other.example', return_path_subdomain: 'rp' });
    assert.equal(r2.status, 201);
    assert.equal(r2.body.records[1].name, 'rp.other.example');
    const got = await api.call('GET', `/v1/domains/${d.id}`, { token: o.token });
    api.conforms('getDomain', 200, got.body);
    assert.deepEqual(got.body.records, d.records);
    const list = await api.call('GET', '/v1/domains?limit=1', { token: o.token });
    api.conforms('listDomains', 200, list.body);
    assert.deepEqual([list.body.data.map((x: { name: string }) => x.name), list.body.has_more], [['other.example'], true]);
    const next = await api.call('GET', `/v1/domains?limit=1&after=${list.body.data[0].id}`, { token: o.token });
    assert.deepEqual([next.body.data.map((x: { name: string }) => x.name), next.body.has_more], [['mail.acme.example'], false]);
  });

  test('create: validation, duplicates, the plan limit, sending keys, other tenants and no secret store', async () => {
    const o = await api.org('scale');
    for (const [body, field] of [
      [{}, 'name'],
      [{ name: 'localhost' }, 'name'],
      [{ name: 'printer.local' }, 'name'],
      [{ name: 'nodot' }, 'name'],
      [{ name: '10.0.0.1' }, 'name'],
      [{ name: 'a..example' }, 'name'],
      [{ name: 'acme.example', return_path_subdomain: 'Bad_Label' }, 'return_path_subdomain'],
      [{ name: 'acme.example', return_path_subdomain: '' }, 'return_path_subdomain'],
      [{ name: 'acme.example', dkim: 'mine' }, 'dkim'],
    ] as const) {
      const r = await create(o.token, body);
      assert.equal(r.status, 422, JSON.stringify(body));
      api.conforms('createDomain', 422, r.body);
      assert.ok(r.body.error.details.some((x: { field: string }) => x.field === field), JSON.stringify(r.body));
    }
    await domain(o, 'acme.example');
    const dup = await create(o.token, { name: 'ACME.example' });
    assert.equal(dup.status, 409);
    api.conforms('createDomain', 409, dup.body);
    assert.equal(dup.body.error.code, 'already_exists');
    // Two at once: one wins.
    const both = await Promise.all([create(o.token, { name: 'race.example' }), create(o.token, { name: 'race.example' })]);
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409]);
    // Another organization may add the same name (it must prove it in DNS like anyone).
    const other = await api.org();
    assert.equal((await create(other.token, { name: 'acme.example' })).status, 201);

    const free = await api.org('free');
    await domain(free, 'one.example');
    const over = await create(free.token, { name: 'two.example' });
    assert.equal(over.status, 403);
    api.conforms('createDomain', 403, over.body);
    assert.equal(over.body.error.details[0].reason_code, 'domain_limit');
    assert.equal((await sql('SELECT count(*)::int AS n FROM flyttmail.domains WHERE organization_id = $1', [free.id])).rows[0].n, 1);

    const key = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'send', permission: 'sending' } });
    assert.equal((await create(key.body.token, { name: 'x.example' })).status, 403);
    const mine = (await api.call('GET', '/v1/domains', { token: o.token })).body.data[0].id as string;
    for (const [m, u] of [['GET', `/v1/domains/${mine}`], ['PATCH', `/v1/domains/${mine}`], ['DELETE', `/v1/domains/${mine}`], ['POST', `/v1/domains/${mine}/verify`]] as const)
      assert.equal((await api.call(m, u, { token: other.token, body: m === 'PATCH' ? { click_tracking: true } : undefined })).status, 404, `${m} ${u}`);
    assert.ok(!(await api.call('GET', '/v1/domains', { token: other.token })).body.data.some((x: { id: string }) => x.id === mine));

    const bare = await startApi({ secrets: undefined });
    try {
      const b = await bare.org();
      const r = await bare.call('POST', '/v1/domains', { token: b.token, body: { name: 'acme.example' } });
      assert.deepEqual([r.status, r.body.error.code], [503, 'service_unavailable']);
      assert.equal((await bare.harness.service.query('SELECT count(*)::int AS n FROM flyttmail.domains')).rows[0].n, 0);
    } finally {
      await bare.close();
    }
  });

  test('verify: nothing published fails; published records verify; then mail sends, DKIM-signed with the stored key', async () => {
    const o = await api.org();
    const d = await domain(o);
    assert.equal((await send(o, `hello@${d.name}`)).body.error.details[0].reason_code, 'domain_not_verified');
    let v = await verify(o, d.id);
    assert.equal(v.status, 'failed');
    assert.deepEqual(v.records.map((r: { status: string }) => r.status), ['failed', 'failed', 'failed', 'pending']);
    assert.equal(v.verified_at, null);
    assert.ok(v.last_checked_at);
    api.dns.publish(d.records.filter((r) => r.purpose !== 'dmarc'));
    v = await verify(o, d.id);
    assert.deepEqual([v.status, v.records.map((r: { status: string }) => r.status)], ['verified', ['verified', 'verified', 'verified', 'pending']]);
    assert.ok(v.verified_at);
    const first = v.verified_at;
    api.dns.publish(d.records.filter((r) => r.purpose === 'dmarc'));
    v = await verify(o, d.id);
    assert.equal(v.records[3].status, 'verified');
    assert.equal(v.verified_at, first, 'verified_at is when it first verified');
    assert.deepEqual(
      (await sql('SELECT result, previous_status FROM flyttmail.domain_verifications WHERE domain_id = $1 ORDER BY checked_at', [d.id])).rows.map((r) => `${r.previous_status}>${r.result}`),
      ['pending>failed', 'failed>verified', 'verified>verified'],
    );
    const next = (await sql('SELECT next_check_at FROM flyttmail.domains WHERE id = $1', [d.id])).rows[0].next_check_at as Date;
    assert.ok(Math.abs(next.getTime() - Date.now() - 24 * 3600_000) < 60_000, 'a verified domain is checked again in 24 hours');

    const s = await send(o, `Acme <hello@${d.name}>`);
    assert.equal(s.status, 202, JSON.stringify(s.body));
    const { t, got } = relay();
    assert.equal(await deliver(o.id, s.body.id, t), 'sent');
    const txt = new Map(d.records.filter((r) => r.type === 'TXT').map((r) => [r.name, r.value]));
    const resolver = async (name: string, type: string) => {
      if (type === 'TXT' && txt.has(name)) return [[txt.get(name)!]];
      throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
    };
    const dkim = await dkimVerify(got[0]!.raw, { resolver });
    assert.deepEqual(dkim.results.map((r: { status: { result: string }; signingDomain?: string }) => `${r.status.result}:${r.signingDomain}`), [`pass:${d.name}`]);
    assert.equal(got[0]!.env.from, `bounce+${s.body.id}@bounces.${d.name}`, 'the return path the SPF and MX records are for');
  });

  test('checks: DKIM with another key, a second SPF record, the wrong bounce MX; a DNS timeout decides nothing', async () => {
    const o = await api.org();
    const d = await domain(o);
    const [dkim, spf, mx] = d.records as [(typeof d.records)[0], (typeof d.records)[0], (typeof d.records)[0]];
    api.dns.publish(d.records);
    assert.equal((await verify(o, d.id)).status, 'verified');
    // DNS stops answering for one record: the domain keeps sending; checked again in an hour.
    api.dns.errors.set(spf.name, 'ETIMEOUT');
    let v = await verify(o, d.id);
    assert.equal(v.status, 'verified');
    assert.equal(v.records[1].status, 'verified', 'an unanswered record keeps its status');
    let row = (await sql('SELECT next_check_at FROM flyttmail.domains WHERE id = $1', [d.id])).rows[0];
    assert.ok(Math.abs(row.next_check_at.getTime() - Date.now() - 3600_000) < 60_000);
    assert.equal((await sql("SELECT result FROM flyttmail.domain_verifications WHERE domain_id = $1 ORDER BY checked_at DESC LIMIT 1", [d.id])).rows[0].result, 'temporary_failure');
    assert.equal((await send(o, `a@${d.name}`)).status, 202);
    api.dns.errors.clear();
    // A new domain whose lookups time out: temporary_failure, not failed.
    const n = await domain(o);
    api.dns.errors.set(n.records[0]!.name, 'ESERVFAIL');
    api.dns.publish(n.records.slice(1));
    assert.equal((await verify(o, n.id)).status, 'temporary_failure');
    api.dns.errors.clear();

    for (const [what, change] of [
      ['another DKIM key', () => api.dns.txt.set(dkim.name, [['v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAother']])],
      ['two SPF records', () => api.dns.txt.set(spf.name, [[spf.value], ['v=spf1 a ~all']])],
      ['SPF without the include', () => api.dns.txt.set(spf.name, [['v=spf1 include:_spf.google.com ~all']])],
      ['the bounce MX elsewhere', () => api.dns.mx.set(mx.name, [{ exchange: 'mx.elsewhere.example', priority: 10 }])],
    ] as const) {
      api.dns.clear();
      api.dns.publish(d.records);
      assert.equal((await verify(o, d.id)).status, 'verified', what);
      change();
      v = await verify(o, d.id);
      assert.equal(v.status, 'failed', what);
    }
    api.dns.clear();
  });

  test('records removed from a verified domain: dns_changed, a security event, sends refused and queued mail failed', async () => {
    const o = await api.org();
    const d = await domain(o);
    api.dns.publish(d.records);
    await verify(o, d.id);
    const queued = await send(o, `hello@${d.name}`);
    assert.equal(queued.status, 202);
    api.dns.txt.delete(d.records[0]!.name);
    const v = await verify(o, d.id);
    assert.deepEqual([v.status, v.verified_at, v.records[0].status], ['failed', null, 'failed']);
    const ev = (await sql("SELECT severity, details FROM flyttmail.security_events WHERE organization_id = $1 AND type = 'domain.dns_changed'", [o.id])).rows;
    assert.equal(ev.length, 1);
    assert.equal(ev[0].severity, 'warning');
    assert.deepEqual(ev[0].details.records.map((r: { purpose: string }) => r.purpose), ['dkim']);
    assert.equal((await send(o, `hello@${d.name}`)).body.error.details[0].reason_code, 'domain_not_verified');
    // Mail accepted before the change is not sent.
    const { t, got } = relay();
    assert.equal(await deliver(o.id, queued.body.id, t), 'failed');
    assert.equal(got.length, 0);
    const events = await api.call('GET', `/v1/emails/${queued.body.id}/events`, { token: o.token });
    assert.ok(events.body.data.some((e: { type: string; data: { reason?: string } }) => e.type === 'email.failed' && e.data.reason === 'domain_not_verified'), JSON.stringify(events.body));
    api.dns.clear();
  });

  test('webhooks: domain.verified, domain.failed and domain.dns_changed once per change, in the contract payload', async () => {
    const o = await api.org();
    const hook = await api.call('POST', '/v1/webhooks', { token: o.token, body: { url: 'https://hooks.example/domains', events: ['domain.verified', 'domain.failed', 'domain.dns_changed'] } });
    assert.equal(hook.status, 201, JSON.stringify(hook.body));
    const other = await api.call('POST', '/v1/webhooks', { token: o.token, body: { url: 'https://hooks.example/emails', events: ['email.sent'] } });
    const d = await domain(o);
    await verify(o, d.id); // pending → failed
    await verify(o, d.id); // failed again: not announced
    api.dns.publish(d.records);
    // Two checks at once (a request and the scheduler, say): one announcement.
    await Promise.all([verify(o, d.id), verify(o, d.id)]);
    await verify(o, d.id);
    api.dns.txt.delete(d.records[1]!.name);
    await verify(o, d.id); // verified → dns_changed
    const got = await deliveries(o.id);
    assert.deepEqual(got.map((x) => x.event_type), ['domain.failed', 'domain.verified', 'domain.dns_changed']);
    assert.equal((await sql('SELECT count(*)::int AS n FROM flyttmail.webhook_deliveries WHERE endpoint_id = $1', [other.body.id])).rows[0].n, 0, 'an endpoint for email events gets none');
    const validate = api.contract.validator(jsonContent((api.contract.api as { webhooks: { event: { post: { requestBody: Record<string, unknown> } } } }).webhooks.event.post.requestBody)!.schema);
    for (const x of got) {
      const p = (await buildPayload(api.harness.service, o.id, x.event_id, x.event_type))!;
      assert.ok(validate(p), JSON.stringify(validate.errors));
      const data = p.data as { id: string; name: string; status: string; records: { purpose: string; status: string }[]; verified_at: string | null };
      assert.deepEqual([p.type, data.id, data.name], [x.event_type, d.id, d.name]);
      assert.equal(data.status, x.event_type === 'domain.verified' ? 'verified' : 'failed');
      if (x.event_type === 'domain.dns_changed') assert.deepEqual(data.records.filter((r) => r.status !== 'verified').map((r) => r.purpose), ['spf']);
      assert.ok(!JSON.stringify(p).includes('p=MIIB'), 'record values are not repeated');
    }
    api.dns.clear();
  });

  test('concurrency: checks waiting on the same domain announce a change once; one live domain per name', async () => {
    const o = await api.org();
    const hook = await api.call('POST', '/v1/webhooks', { token: o.token, body: { url: 'https://hooks.example/d', events: ['domain.verified'] } });
    assert.equal(hook.status, 201);
    const d = await domain(o);
    api.dns.publish(d.records);
    // Another transaction holds the domain row while two checks arrive; both wait, then run one after the other.
    const holder = await api.harness.service.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT 1 FROM flyttmail.domains WHERE id = $1 FOR UPDATE', [d.id]);
      const both = Promise.all([verify(o, d.id), verify(o, d.id)]);
      await new Promise((r) => setTimeout(r, 400));
      await holder.query('COMMIT');
      await both;
    } finally {
      holder.release();
    }
    assert.deepEqual((await deliveries(o.id)).map((x) => x.event_type), ['domain.verified']);
    assert.deepEqual(
      (await sql('SELECT previous_status FROM flyttmail.domain_verifications WHERE domain_id = $1 ORDER BY checked_at', [d.id])).rows.map((r) => r.previous_status),
      ['pending', 'verified'],
    );
    // The database keeps one live domain of a name per organization, whatever the API does.
    await assert.rejects(
      sql("INSERT INTO flyttmail.domains (organization_id, domain_name, dkim_selector, dkim_public_key, dkim_private_key_ref) VALUES ($1, $2, 'x', 'x', 'x')", [o.id, d.name]),
      /domains_org_name_live/,
    );
    api.dns.clear();
  });

  test('the scheduler: due domains checked once by concurrent runs; not-due and deleted domains left alone', async () => {
    const o = await api.org();
    const due = [await domain(o), await domain(o), await domain(o)];
    const later = await domain(o);
    const gone = await domain(o);
    for (const d of [...due, later, gone]) api.dns.publish(d.records);
    await sql("UPDATE flyttmail.domains SET next_check_at = now() + interval '1 hour' WHERE organization_id <> $1 AND deleted_at IS NULL", [o.id]);
    await sql("UPDATE flyttmail.domains SET next_check_at = now() - interval '1 minute' WHERE id = ANY($1)", [[...due, gone].map((d) => d.id)]);
    assert.equal((await api.call('DELETE', `/v1/domains/${gone.id}`, { token: o.token })).status, 200);
    const counts = await Promise.all([checkDueDomains(api.harness.service, api.dns, { batch: 2 }), checkDueDomains(api.harness.service, api.dns, { batch: 2 })]);
    const total = counts[0] + counts[1] + (await checkDueDomains(api.harness.service, api.dns));
    assert.equal(total, 3);
    const rows = (await sql('SELECT id, verification_status, (SELECT count(*)::int FROM flyttmail.domain_verifications v WHERE v.domain_id = d.id) AS checks FROM flyttmail.domains d WHERE organization_id = $1', [o.id])).rows;
    const by = new Map(rows.map((r) => [r.id, r]));
    for (const d of due) assert.deepEqual([by.get(d.id).verification_status, by.get(d.id).checks], ['verified', 1]);
    assert.deepEqual([by.get(later.id).verification_status, by.get(later.id).checks], ['pending', 0], 'not due yet (10 minutes after adding)');
    assert.equal(by.get(gone.id).checks, 0);
    assert.equal(await checkDueDomains(api.harness.service, api.dns), 0, 'nothing due now');
    api.dns.clear();
  });

  test('update tracking; delete: hidden, its key removed, sends and queued mail stopped, history kept, name reusable', async () => {
    const o = await api.org();
    const d = await domain(o);
    const u = await api.call('PATCH', `/v1/domains/${d.id}`, { token: o.token, body: { click_tracking: true } });
    api.conforms('updateDomain', 200, u.body);
    assert.deepEqual([u.body.open_tracking, u.body.click_tracking], [false, true]);
    for (const body of [{}, { click_tracking: 'yes' }, { dkim: true }]) {
      const r = await api.call('PATCH', `/v1/domains/${d.id}`, { token: o.token, body });
      assert.equal(r.status, 422, JSON.stringify(body));
      api.conforms('updateDomain', 422, r.body);
    }
    api.dns.publish(d.records);
    await verify(o, d.id);
    const sent = await send(o, `hello@${d.name}`);
    const { t } = relay();
    assert.equal(await deliver(o.id, sent.body.id, t), 'sent');
    const queued = await send(o, `hello@${d.name}`);
    const key = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'restricted', domain_id: d.id } });
    assert.equal(key.status, 201);
    const ref = (await sql('SELECT dkim_private_key_ref FROM flyttmail.domains WHERE id = $1', [d.id])).rows[0].dkim_private_key_ref;

    const del = await api.call('DELETE', `/v1/domains/${d.id}`, { token: o.token });
    assert.equal(del.status, 200);
    api.conforms('deleteDomain', 200, del.body);
    assert.equal((await api.call('GET', `/v1/domains/${d.id}`, { token: o.token })).status, 404);
    assert.equal((await api.call('DELETE', `/v1/domains/${d.id}`, { token: o.token })).status, 404);
    assert.equal((await api.call('POST', `/v1/domains/${d.id}/verify`, { token: o.token })).status, 404);
    assert.ok(!(await api.call('GET', '/v1/domains', { token: o.token })).body.data.some((x: { id: string }) => x.id === d.id));
    await assert.rejects(api.secrets.get(ref), /not_found/, 'the DKIM key is removed from the store');
    assert.equal((await sql("SELECT severity FROM flyttmail.security_events WHERE organization_id = $1 AND type = 'domain.deleted'", [o.id])).rows[0].severity, 'warning');
    assert.equal((await send(o, `hello@${d.name}`)).body.error.details[0].reason_code, 'domain_not_found');
    assert.equal(await deliver(o.id, queued.body.id, relay().t), 'failed');
    const ev = await api.call('GET', `/v1/emails/${queued.body.id}/events`, { token: o.token });
    assert.ok(ev.body.data.some((e: { type: string; data: { reason?: string } }) => e.type === 'email.failed' && e.data.reason === 'domain_deleted'));
    // History: the sent email is still there, with its domain.
    const old = await api.call('GET', `/v1/emails/${sent.body.id}`, { token: o.token });
    assert.equal(old.status, 200);
    assert.equal(old.body.from, `hello@${d.name}`);
    // A key cannot be restricted to it any more; the name can be added again, with a new key.
    const k2 = await api.call('POST', '/v1/api-keys', { token: o.token, body: { name: 'r2', domain_id: d.id } });
    assert.equal(k2.status, 422);
    const again = await domain(o, d.name);
    assert.notEqual(again.id, d.id);
    assert.notEqual(again.records[0]!.value, d.records[0]!.value);
    api.dns.clear();
  });
});
