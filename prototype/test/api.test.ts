import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createSign } from 'node:crypto';
import { setup } from './helpers.ts';
import { render } from '../src/services/templates.ts';
import { webhookSignature } from '../src/worker.ts';
import { hmac } from '../src/lib/util.ts';
import { mxProvider, deliverWithFailover, ProviderUnavailableError, type Provider } from '../src/services/providers.ts';
import { evaluateAccounts } from '../src/services/security.ts';
import { sign } from '../src/services/tracking.ts';

test('auth: missing, invalid and valid keys', async () => {
  const t = await setup();
  assert.equal((await t.call('GET', '/v1/account', undefined, '')).status, 401);
  assert.equal((await t.call('GET', '/v1/account', undefined, 'fm_nope')).status, 401);
  const ok = await t.call('GET', '/v1/account');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.limits.name, 'Business');
});

test('pages: the homepage at /, the console at /console, their brand files, nothing from another site', async () => {
  const t = await setup();
  const home = await t.app.inject({ method: 'GET', url: '/' });
  assert.equal(home.statusCode, 200);
  assert.match(home.headers['content-type'] as string, /text\/html/);
  assert.match(home.body, /<title>FlyttMail — email infrastructure<\/title>/);
  assert.match(home.body, /href="\/console"/);
  const console_ = await t.app.inject({ method: 'GET', url: '/console' });
  assert.equal(console_.statusCode, 200);
  assert.match(console_.body, /<title>FlyttMail Console<\/title>/);
  for (const r of [home, console_]) {
    assert.match(r.headers['content-security-policy'] as string, /^default-src 'self';/);
    assert.doesNotMatch(r.body, /<(script|link)[^>]+(src|href)="https?:/, 'nothing loaded from another site');
    assert.match(r.body, /href="\/assets\/brand\.css"/);
    assert.match(r.body, /src="\/assets\/theme\.js"/);
  }
  const css = await t.app.inject({ method: 'GET', url: '/assets/brand.css' });
  assert.equal(css.statusCode, 200);
  assert.match(css.headers['content-type'] as string, /text\/css/);
  assert.match(css.body, /--accent:light-dark\(#0F7F6C,#C6F135\)/, 'Fjord pine in light, Signal lime in dark');
  const fonts = [...css.body.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1]);
  assert.equal(fonts.length, 3);
  for (const url of fonts) {
    const f = await t.app.inject({ method: 'GET', url });
    assert.equal(f.statusCode, 200, url);
    assert.equal(f.headers['content-type'], 'font/woff2');
    assert.equal(f.rawPayload.subarray(0, 4).toString(), 'wOF2');
  }
  assert.equal((await t.app.inject({ method: 'GET', url: '/assets/theme.js' })).statusCode, 200);
  assert.equal((await t.app.inject({ method: 'GET', url: '/assets/fonts/LICENSE-Inter.txt' })).statusCode, 200);
  for (const url of ['/assets/../src/config.ts', '/assets/nope.css', '/assets/fonts/']) {
    assert.equal((await t.app.inject({ method: 'GET', url })).statusCode, 404, url);
  }
});

test('template starters: three designs for three emails, each renders and saves as a template', async () => {
  const t = await setup();
  const { data } = (await t.call('GET', '/v1/template-starters')).body;
  assert.deepEqual([...new Set(data.map((s: { style: string }) => s.style))], ['fjord', 'signal', 'letterpress']);
  assert.deepEqual([...new Set(data.map((s: { kind: string }) => s.kind))], ['welcome', 'receipt', 'password-reset']);
  assert.equal(data.length, 9);
  for (const s of data) {
    assert.match(s.html, /^<!DOCTYPE html>/);
    assert.doesNotMatch(s.html, /flyttmail/i, 'the customer\'s brand only');
    assert.doesNotMatch(s.html, /<(script|link|img)\b/i, 'nothing that email clients block');
    assert.ok(s.text.length > 40);
    const created = await t.call('POST', '/v1/templates', { name: s.name, subject: s.subject, html: s.html, text: s.text });
    assert.equal(created.status, 201, s.id);
    const pv = (await t.call('POST', `/v1/templates/${created.body.id}/preview`, { variables: s.variables })).body;
    assert.doesNotMatch(pv.subject + pv.html + pv.text, /\{\{/, `${s.id}: every variable is filled`);
    assert.match(pv.html, /Acme/);
    for (const v of Object.values(s.variables) as string[]) assert.ok(pv.html.includes(v) && pv.text.includes(v), `${s.id}: ${v} shown`);
  }
  const escaped = (await t.call('POST', `/v1/templates/${(await t.call('GET', '/v1/templates')).body.data[0].id}/preview`, { variables: { company_name: '<b>x</b>' } })).body;
  assert.match(escaped.html, /&lt;b&gt;x&lt;\/b&gt;/, 'variables are escaped in HTML');
  assert.equal((await t.app.inject({ method: 'GET', url: '/v1/template-starters' })).statusCode, 401);
});

test('domain: DNS records, verification, and sending requires a verified domain', async () => {
  const t = await setup();
  const blocked = await t.call('POST', '/v1/emails', { from: 'a@acme.test', to: 'b@example.org', subject: 'x', text: 'y' });
  assert.equal(blocked.status, 403);
  const d = (await t.call('POST', '/v1/domains', { name: 'acme.test' })).body;
  assert.deepEqual(d.records.map((r: { purpose: string }) => r.purpose), ['dkim', 'spf', 'return_path', 'dmarc']);
  const failed = (await t.call('POST', `/v1/domains/${d.id}/verify`)).body;
  assert.equal(failed.status, 'failed');
  const v = await t.verifiedDomain('other.test');
  assert.equal(v.status, 'verified');
});

test('send: queue → worker → DKIM-signed delivery with events', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const res = await t.call('POST', '/v1/emails', {
    from: 'Acme <hello@acme.test>',
    to: ['ada@example.org'],
    bcc: 'audit@example.org',
    subject: 'Hello',
    html: '<p>Hi</p>',
    tags: [{ name: 'type', value: 'welcome' }],
  });
  assert.equal(res.status, 202);
  await t.work();
  const email = (await t.call('GET', `/v1/emails/${res.body.id}`)).body;
  assert.equal(email.status, 'delivered');
  assert.deepEqual(email.events.map((e: { type: string }) => e.type), ['email.queued', 'email.delivered', 'email.delivered']);
  const [raw] = t.outbox();
  assert.match(raw, /DKIM-Signature: .*d=acme\.test/);
  assert.doesNotMatch(raw, /^Bcc:/m);
  assert.match(raw, /X-Flyttmail-Id: em_/i);
});

test('send: idempotency key returns the original email', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const body = { from: 'hello@acme.test', to: 'a@example.org', subject: 's', text: 't' };
  const a = await t.call('POST', '/v1/emails', body, undefined, { 'idempotency-key': 'order-42' });
  const b = await t.call('POST', '/v1/emails', body, undefined, { 'idempotency-key': 'order-42' });
  assert.equal(a.body.id, b.body.id);
  assert.equal(b.body.idempotent_replay, true);
  assert.equal((await t.call('GET', '/v1/account')).body.usage.day, 1);
});

test('send: validation, header injection and dangerous attachments are rejected', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const base = { from: 'hello@acme.test', to: 'a@example.org', subject: 's', text: 't' };
  assert.equal((await t.call('POST', '/v1/emails', { ...base, to: 'not-an-email' })).status, 422);
  assert.equal((await t.call('POST', '/v1/emails', { ...base, headers: { 'X-A': 'a\r\nBcc: x@y.z' } })).status, 422);
  const exe = await t.call('POST', '/v1/emails', { ...base, attachments: [{ filename: 'invoice.pdf.exe', content: 'TVqQAAMAAAA=' }] });
  assert.equal(exe.status, 422);
  assert.equal(exe.body.error.code, 'attachment_blocked');
  const mz = await t.call('POST', '/v1/emails', { ...base, attachments: [{ filename: 'invoice.pdf', content: 'TVqQAAMAAAA=' }] });
  assert.equal(mz.body.error.code, 'attachment_blocked');
});

test('send: batch, scheduling, cancel and plan gating', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const batch = await t.call('POST', '/v1/emails/batch', [
    { from: 'hello@acme.test', to: 'a@example.org', subject: '1', text: '1' },
    { from: 'hello@acme.test', to: 'b@example.org', subject: '2', text: '2', scheduled_at: new Date(Date.now() + 3600_000).toISOString() },
  ]);
  assert.equal(batch.status, 202);
  assert.deepEqual(batch.body.data.map((d: { status: string }) => d.status), ['queued', 'scheduled']);
  await t.work();
  const scheduledId = batch.body.data[1].id;
  assert.equal((await t.call('GET', `/v1/emails/${scheduledId}`)).body.status, 'scheduled');
  assert.equal((await t.call('POST', `/v1/emails/${scheduledId}/cancel`)).body.status, 'canceled');

  const free = await setup({ plan: 'starter' });
  await free.verifiedDomain();
  const s = await free.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'a@example.org', subject: 's', text: 't', scheduled_at: new Date(Date.now() + 3600_000).toISOString() });
  assert.equal(s.body.error.code, 'plan_upgrade_required');
  assert.equal((await free.call('POST', '/v1/webhooks', { url: 'https://x.test' })).status, 403);
});

test('quota: daily limit returns 429', async () => {
  const t = await setup({ plan: 'starter' });
  await t.verifiedDomain();
  t.db.prepare('INSERT INTO usage_daily (account_id, day, emails) VALUES (?, ?, 100)').run(t.account.id, new Date().toISOString().slice(0, 10));
  const r = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'a@example.org', subject: 's', text: 't' });
  assert.equal(r.status, 429);
  assert.equal(r.body.error.code, 'daily_quota_exceeded');
});

test('templates: rendering, versions and sending by template', async () => {
  assert.equal(render('Hi {{ name }} {{{ raw }}} {{ missing | "there" }}', { name: '<b>', raw: '<i>' }, 'html'), 'Hi &lt;b&gt; <i> there');
  const t = await setup();
  await t.verifiedDomain();
  const tpl = (await t.call('POST', '/v1/templates', { name: 'welcome', subject: 'Welcome {{ first_name }}', html: '<p>v1 {{ first_name }}</p>' })).body;
  await t.call('PATCH', `/v1/templates/${tpl.id}`, { html: '<p>v2 {{ first_name }}</p>' });
  const versions = (await t.call('GET', `/v1/templates/${tpl.id}/versions`)).body.data;
  assert.deepEqual(versions.map((v: { version: number }) => v.version), [2, 1]);
  const preview = (await t.call('POST', `/v1/templates/welcome/preview`, { variables: { first_name: 'Ada' }, version: 1 })).body;
  assert.equal(preview.html, '<p>v1 Ada</p>');
  const sent = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'a@example.org', template: { id: 'welcome', variables: { first_name: 'Ada' } } });
  const email = (await t.call('GET', `/v1/emails/${sent.body.id}`)).body;
  assert.equal(email.subject, 'Welcome Ada');
  assert.equal(email.html, '<p>v2 Ada</p>');
});

test('suppressions: suppressed recipients are skipped', async () => {
  const t = await setup();
  await t.verifiedDomain();
  await t.call('POST', '/v1/suppressions', { email: 'gone@example.org' });
  const r = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'gone@example.org', subject: 's', text: 't' });
  await t.work();
  assert.equal((await t.call('GET', `/v1/emails/${r.body.id}`)).body.status, 'suppressed');
  assert.equal(t.outbox().length, 0);
});

test('delivery: hard bounce suppresses, deferral retries, failover skips a dead provider', async () => {
  const bouncing: Provider = {
    name: 'smtp',
    async deliver(msg) {
      return {
        provider: 'smtp',
        final: true,
        messageId: 'x',
        results: msg.envelope.to.map((r) => (r.startsWith('bad') ? { recipient: r, outcome: 'bounced', response: '550 no such user' } : { recipient: r, outcome: 'deferred', response: '421 try later' })),
      };
    },
  };
  const t = await setup({ providers: [bouncing] });
  await t.verifiedDomain();
  const r = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: ['bad@example.org', 'slow@example.org'], subject: 's', text: 't' });
  await t.work();
  const e = (await t.call('GET', `/v1/emails/${r.body.id}`)).body;
  assert.equal(e.status, 'deferred');
  assert.ok(e.events.some((x: { type: string }) => x.type === 'email.bounced'));
  const sup = (await t.call('GET', '/v1/suppressions')).body.data;
  assert.equal(sup[0].email, 'bad@example.org');

  const dead: Provider = { name: 'ses', deliver: async () => { throw new ProviderUnavailableError('ses down'); } };
  const ok: Provider = { name: 'smtp', deliver: async (m) => ({ provider: 'smtp', final: false, messageId: 'm', results: m.envelope.to.map((x) => ({ recipient: x, outcome: 'accepted' })) }) };
  const res = await deliverWithFailover([dead, ok], { mail: {}, envelope: { from: 'a@b.c', to: ['x@y.z'] } });
  assert.equal(res.provider, 'smtp');
});

test('mx provider: null MX and missing domain bounce', async () => {
  const resolver = {
    resolveTxt: async () => [],
    resolveMx: async (d: string) => {
      if (d === 'nomail.test') return [{ exchange: '', priority: 0 }];
      throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' });
    },
  };
  const p = mxProvider('mta.test', resolver);
  const res = await p.deliver({ mail: { from: 'a@acme.test', subject: 's', text: 't' }, envelope: { from: 'a@acme.test', to: ['x@nomail.test', 'y@missing.test'] } });
  assert.deepEqual(res.results.map((r) => r.outcome), ['bounced', 'bounced']);
});

test('webhooks: signed delivery of events', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const hook = (await t.call('POST', '/v1/webhooks', { url: 'https://hooks.example.org/in', events: ['email.delivered'] })).body;
  await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'a@example.org', subject: 's', text: 't' });
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const fakeFetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, headers: init.headers as Record<string, string>, body: init.body as string });
    return new Response('ok', { status: 200 });
  }) as unknown as typeof fetch;
  await t.work(fakeFetch);
  assert.equal(calls.length, 1);
  const sig = calls[0].headers['flyttmail-signature'];
  const ts = Number(sig.match(/t=(\d+)/)![1]);
  assert.equal(sig, webhookSignature(hook.secret, ts, calls[0].body));
  assert.equal(JSON.parse(calls[0].body).type, 'email.delivered');
});

test('tracking: opens, signed click redirects, forged links rejected', async () => {
  const t = await setup();
  const d = await t.verifiedDomain();
  await t.call('PATCH', `/v1/domains/${d.id}`, { open_tracking: true, click_tracking: true });
  const r = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'a@example.org', subject: 's', html: '<p><a href="https://shop.example.org/x?a=1&amp;b=2">Buy</a></p>' });
  await t.work();
  const raw = t.outbox()[0].replace(/=\r?\n/g, '').replace(/=3D/g, '=');
  const click = raw.match(/https:\/\/fm\.test(\/t\/c\/[^"]+)/)![1].replace(/&amp;/g, '&');
  const open = raw.match(/https:\/\/fm\.test(\/t\/o\/[^"]+)/)![1];
  const c = await t.app.inject({ method: 'GET', url: click });
  assert.equal(c.statusCode, 302);
  assert.equal(c.headers.location, 'https://shop.example.org/x?a=1&b=2');
  assert.equal((await t.app.inject({ method: 'GET', url: open })).statusCode, 200);
  const forged = await t.app.inject({ method: 'GET', url: `/t/c/${r.body.id}/deadbeef?u=${encodeURIComponent('https://evil.test')}` });
  assert.equal(forged.statusCode, 400);
  const a = (await t.call('GET', '/v1/analytics')).body;
  assert.equal(a.totals['email.opened'], 1);
  assert.equal(a.totals['email.clicked'], 1);
});

test('campaigns: segmented broadcast with one-click unsubscribe', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const aud = (await t.call('POST', '/v1/audiences', { name: 'News' })).body;
  await t.call('POST', `/v1/audiences/${aud.id}/contacts/import`, {
    contacts: [
      { email: 'pro@example.org', first_name: 'Pia', data: { plan: 'pro' } },
      { email: 'free@example.org', data: { plan: 'free' } },
    ],
  });
  const bc = (await t.call('POST', '/v1/broadcasts', { audience_id: aud.id, from: 'News <news@acme.test>', subject: 'Hi {{ first_name }}', html: '<p>News</p>', segment: [{ field: 'data.plan', op: 'eq', value: 'pro' }] })).body;
  assert.equal((await t.call('GET', `/v1/broadcasts/${bc.id}`)).body.estimated_recipients, 1);
  await t.call('POST', `/v1/broadcasts/${bc.id}/send`, {});
  await t.work();
  const sent = (await t.call('GET', `/v1/broadcasts/${bc.id}`)).body;
  assert.equal(sent.status, 'sent');
  assert.equal(sent.total_recipients, 1);
  const raw = t.outbox()[0];
  assert.match(raw, /Subject: Hi Pia/);
  assert.match(raw, /List-Unsubscribe-Post: List-Unsubscribe=One-Click/);
  const unsub = raw.match(/List-Unsubscribe:\s*<https:\/\/fm\.test([^>]+)>/)![1];
  assert.match((await t.app.inject({ method: 'GET', url: unsub })).body, /<form method="post">/);
  assert.equal((await t.app.inject({ method: 'POST', url: unsub, payload: 'List-Unsubscribe=One-Click', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).statusCode, 200);
  const sup = (await t.call('GET', '/v1/suppressions')).body.data;
  assert.deepEqual(sup.map((s: { email: string; reason: string }) => [s.email, s.reason]), [['pro@example.org', 'unsubscribe']]);
});

test('automation: event-triggered send, wait, condition', async () => {
  const t = await setup();
  await t.verifiedDomain();
  await t.call('POST', '/v1/templates', { name: 'welcome', subject: 'Welcome {{ name }}', text: 'Hi {{ name }}' });
  await t.call('POST', '/v1/templates', { name: 'tips', subject: 'Tips', text: 'Tips' });
  const auto = await t.call('POST', '/v1/automations', {
    name: 'Onboarding',
    trigger: { type: 'event', event: 'user.signed_up' },
    steps: [
      { type: 'send', template: 'welcome', from: 'hello@acme.test' },
      { type: 'wait', duration: '1d' },
      { type: 'condition', conditions: [{ field: 'plan', op: 'eq', value: 'trial' }] },
      { type: 'send', template: 'tips', from: 'hello@acme.test' },
    ],
  });
  assert.equal(auto.status, 201);
  const ev = await t.call('POST', '/v1/events', { name: 'user.signed_up', email: 'new@example.org', data: { name: 'Nils', plan: 'trial' } });
  assert.equal(ev.body.automation_runs.length, 1);
  await t.work();
  assert.equal(t.outbox().length, 1);
  assert.match(t.outbox()[0], /Subject: Welcome Nils/);
  // Fast-forward the wait.
  t.db.prepare("UPDATE automation_runs SET next_run_at = '2000-01-01T00:00:00Z'").run();
  await t.work();
  assert.equal(t.outbox().length, 2);
  const runs = (await t.call('GET', '/v1/automations')).body.data[0].runs;
  assert.equal(runs.completed, 1);
});

test('security: high bounce rate auto-suspends; mail is held; admin reinstates', async () => {
  const t = await setup();
  await t.verifiedDomain();
  const r = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'a@example.org', subject: 's', text: 't' });
  const ins = t.db.prepare("INSERT INTO email_events (id, account_id, email_id, type, recipient, created_at) VALUES (?,?,?,?,?,?)");
  for (let i = 0; i < 150; i++) ins.run(`evt_b${i}`, t.account.id, r.body.id, i < 30 ? 'email.bounced' : 'email.sent', `x${i}@e.org`, new Date().toISOString());
  assert.deepEqual(evaluateAccounts(t.db), [t.account.id]);
  assert.equal((await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'b@example.org', subject: 's', text: 't' })).body.error.code, 'account_suspended');
  assert.equal((await t.call('GET', '/v1/account')).body.suspended_reason, 'high_bounce_rate');
  await t.work();
  assert.equal(t.outbox().length, 0, 'queued mail is held while suspended');
  const events = await t.app.inject({ method: 'GET', url: '/admin/security-events', headers: { authorization: 'Bearer admin-secret' } });
  assert.ok(events.json().data.some((e: { type: string }) => e.type === 'account.suspended'));
  await t.app.inject({ method: 'PATCH', url: `/admin/accounts/${t.account.id}`, payload: { status: 'active' }, headers: { authorization: 'Bearer admin-secret' } });
  await t.work();
  assert.equal(t.outbox().length, 1);
});

test('security: events are forwarded to OPALAVA with a signature', async () => {
  const t = await setup({ config: { opalavaWebhookUrl: 'https://opalava.test/ingest', opalavaSecret: 'op-secret' } });
  await t.verifiedDomain();
  const got: { body: string; sig: string }[] = [];
  const f = (async (_u: string, init: RequestInit) => {
    got.push({ body: init.body as string, sig: (init.headers as Record<string, string>)['x-flyttmail-signature'] });
    return new Response('', { status: 202 });
  }) as unknown as typeof fetch;
  await t.work(f);
  assert.equal(got.length, 1);
  const ts = got[0].sig.match(/t=(\d+)/)![1];
  assert.equal(got[0].sig, `t=${ts},v1=${hmac('op-secret', `${ts}.${got[0].body}`)}`);
  assert.ok(JSON.parse(got[0].body).events.some((e: { type: string }) => e.type === 'domain.created'));
});

test('SES feedback: signed SNS complaint suppresses the recipient', async () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } });
  const t = await setup();
  await t.verifiedDomain();
  const r = await t.call('POST', '/v1/emails', { from: 'hello@acme.test', to: 'angry@example.org', subject: 's', text: 't' });
  const message = JSON.stringify({ notificationType: 'Complaint', mail: { commonHeaders: { messageId: `<${r.body.id}@acme.test>` } }, complaint: { complainedRecipients: [{ emailAddress: 'angry@example.org' }] } });
  const m: Record<string, string> = { Type: 'Notification', MessageId: 'm1', TopicArn: 'arn:aws:sns:eu-north-1:1:ses', Message: message, Timestamp: new Date().toISOString(), SignatureVersion: '2', SigningCertURL: 'https://sns.eu-north-1.amazonaws.com/cert.pem' };
  const s = createSign('RSA-SHA256');
  s.update(['Message', 'MessageId', 'Timestamp', 'TopicArn', 'Type'].map((k) => `${k}\n${m[k]}\n`).join(''));
  m.Signature = s.sign(privateKey, 'base64');
  const { buildServer } = await import('../src/server.ts');
  const app = buildServer({ db: t.db, config: t.config, resolver: t.dns, snsCertFetcher: async () => publicKey });
  const url = `/feedback/ses/${sign(t.config.signingSecret, 'ses-feedback')}`;
  const bad = await app.inject({ method: 'POST', url, payload: JSON.stringify({ ...m, Signature: 'AAAA' }), headers: { 'content-type': 'text/plain' } });
  assert.equal(bad.statusCode, 403);
  const ok = await app.inject({ method: 'POST', url, payload: JSON.stringify(m), headers: { 'content-type': 'text/plain' } });
  assert.equal(ok.json().processed, true);
  const sup = (await t.call('GET', '/v1/suppressions')).body.data;
  assert.equal(sup[0].reason, 'complaint');
});
