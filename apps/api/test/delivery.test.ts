// WPs 1.5, 1.9: from an accepted send to a delivered (or bounced, deferred, failed, uncertain) message. The send goes
// through the API; the outbox relay and the scheduler publish it to the Redis queue of its stream; the delivery worker
// claims it, builds and signs it, hands it to a transport, and records what happened. Transports here are a scripted
// SMTP server (the real protocol) or a stub that answers as a test tells it to.
import { describe, test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { Queue, type Job } from 'bullmq';
import { dkimVerify } from 'mailauth/lib/dkim/verify.js';
import { LocalContentStore } from '@flyttmail/content-store';
import { redisOptions, sendQueue, type SendJob, type Stream } from '@flyttmail/queues';
import { promoteRetries, promoteScheduled, relayOutbox, sweepAbandoned, tick, type SendQueues } from '@flyttmail/scheduler';
import { deliverMessage, smtpRelay, startWorkers, type AttemptResult, type DeliveryDeps, type Envelope, type Transport } from '@flyttmail/delivery-worker';
import { scriptedServer, type ScriptedServer } from '@flyttmail/delivery-worker/testing';
import { skip as noDatabase, startApi, type Api } from './helpers.ts';

const redisUrl = process.env.REDIS_URL;
const skip = noDatabase || (redisUrl ? false : 'REDIS_URL not set: delivery is NOT verified in this run');

const pem = () => generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const txtOf = (key: string) => `v=DKIM1; k=rsa; p=${createPublicKey(key).export({ type: 'spki', format: 'der' }).toString('base64')}`;
const CUSTOMER_KEY = pem();
const PLATFORM_KEY = pem();
const KEYS: Record<string, string> = { 'secret://test/dkim': CUSTOMER_KEY, 'secret://test/platform-dkim': PLATFORM_KEY };

/** A transport that answers as the test says, and keeps what it was given. */
function stub(name: string, answer: (env: Envelope) => AttemptResult) {
  const calls: { raw: Buffer; envelope: Envelope }[] = [];
  const t: Transport & { calls: typeof calls } = {
    name,
    calls,
    async send(raw, envelope) {
      calls.push({ raw, envelope });
      return answer(envelope);
    },
  };
  return t;
}
const accept = (env: Envelope): AttemptResult => ({ outcome: 'answered', stage: 'final_reply', recipients: env.to.map((email) => ({ email, outcome: 'accepted', response: '250 ok' })), response: '250 ok', code: '250', providerMessageId: null });
const deferAll = (env: Envelope): AttemptResult => ({ outcome: 'answered', stage: 'final_reply', recipients: env.to.map((email) => ({ email, outcome: 'deferred', response: '451 later' })), response: '451 later', code: '451', providerMessageId: null });
const unavailable = (): AttemptResult => ({ outcome: 'unavailable', stage: 'connect', response: 'ECONNREFUSED', code: 'ECONNECTION' });
const uncertain = (): AttemptResult => ({ outcome: 'uncertain', stage: 'final_reply', response: 'Connection closed', code: 'ECONNECTION' });

describe('FlyttMail delivery: relay, queue, worker (WPs 1.5, 1.9)', { skip }, () => {
  let api: Api;
  let queues: SendQueues;
  const prefix = `fmtest-${randomBytes(4).toString('hex')}`;
  before(async () => {
    api = await startApi();
    queues = new Map((['transactional', 'marketing'] as Stream[]).map((s) => [s, new Queue<SendJob>(sendQueue(s), { connection: redisOptions(redisUrl!), prefix })]));
  });
  // Each test publishes only its own sends: whatever earlier tests left unpublished, or in the queues, is cleared.
  beforeEach(async () => {
    await api.harness.service.query('UPDATE flyttmail.outbox SET published_at = now() WHERE published_at IS NULL');
    for (const q of queues.values()) await q.obliterate({ force: true });
  });
  after(async () => {
    for (const q of queues?.values() ?? []) {
      await q.obliterate({ force: true }).catch(() => {});
      await q.close();
    }
    await api?.close();
  });

  const sql = (text: string, params: unknown[] = []) => api.harness.service.query(text, params);
  const deps = (transports: Transport[], extra: Partial<DeliveryDeps> = {}): DeliveryDeps => ({
    pool: api.harness.service,
    store: new LocalContentStore(api.contentDir),
    secrets: {
      async field(ref, name) {
        assert.equal(name, 'private_key');
        const k = KEYS[ref];
        if (!k) throw new Error(`no secret at ${ref}`);
        return k;
      },
    },
    transports,
    random: () => 0.5,
    ...extra,
  });

  async function sender(plan = 'business') {
    const o = await api.org(plan);
    await sql(
      `INSERT INTO flyttmail.domains (organization_id, domain_name, verification_status, dkim_selector, dkim_public_key, dkim_private_key_ref, verified_at)
       VALUES ($1, 'acme.example', 'verified', 'fm1', 'MIIB-test', 'secret://test/dkim', now())`,
      [o.id],
    );
    return o;
  }
  async function send(token: string, extra: Record<string, unknown> = {}) {
    const r = await api.call('POST', '/v1/emails', { token, body: { from: 'Acme <hello@acme.example>', to: 'ada@example.org', subject: 'Hello', html: '<p>Hi</p>', text: 'Hi', ...extra } });
    assert.equal(r.status, 202, JSON.stringify(r.body));
    return r.body.id as string;
  }
  const job = (orgId: string, id: string): SendJob => ({ message_id: id, organization_id: orgId });
  const status = async (id: string) => (await sql('SELECT message_status FROM flyttmail.messages WHERE id = $1', [id])).rows[0].message_status as string;
  const recipients = async (id: string) => (await sql('SELECT email, status FROM flyttmail.recipients WHERE message_id = $1 ORDER BY email', [id])).rows.map((r) => `${r.email}:${r.status}`);
  const events = async (id: string) => (await sql('SELECT type FROM flyttmail.email_events WHERE message_id = $1 ORDER BY occurred_at, id', [id])).rows.map((r) => r.type as string);
  const deadLetters = async (id: string) => (await sql("SELECT reason FROM flyttmail.dead_letters WHERE ref_id = $1 AND kind = 'delivery' ORDER BY id", [id])).rows.map((r) => r.reason as string);
  const attempts = async (id: string) =>
    (await sql("SELECT attempt_number, smtp_stage, outcome, routing_decision FROM flyttmail.delivery_attempts WHERE message_id = $1 ORDER BY attempt_number, (routing_decision->>'position')::int", [id])).rows.map(
      (r) => `${r.attempt_number}:${r.routing_decision.transport}:${r.smtp_stage}:${r.outcome}`,
    );
  /** The message's retry is due, and the scheduler has taken its row. */
  const dueNow = async (id: string) => {
    await sql("UPDATE flyttmail.retry_jobs SET run_at = now() - interval '1 second' WHERE ref_id = $1", [id]);
    assert.ok((await promoteRetries(api.harness.service)) >= 1);
  };
  /** The relay, as the scheduler runs it, then the outbox rows still unpublished for this message. */
  const relay = async () => relayOutbox(api.harness.service, queues);

  test('end to end: API → outbox relay → send.transactional → worker → SMTP; signed, Bcc in the envelope only, VERP', async () => {
    const o = await sender();
    const server: ScriptedServer = await scriptedServer({});
    const workers = startWorkers(
      deps([smtpRelay({ host: '127.0.0.1', port: server.port, secure: false, requireTls: false, heloHostname: 'worker.test', dsn: false })], {
        platformDkim: { domain: 'mail.flyttmail.test', selector: 'fm1', keyRef: 'secret://test/platform-dkim' },
      }),
      { connection: redisOptions(redisUrl!), streams: ['transactional'], concurrency: { transactional: 2 }, prefix },
    );
    try {
      const done = new Promise<Job<SendJob>>((resolve, reject) => {
        workers[0].on('completed', resolve);
        workers[0].on('failed', (_j, err) => reject(err));
      });
      const id = await send(o.token, { cc: ['Bob <bob@example.org>'], bcc: ['carol@example.org'] });
      assert.deepEqual(await tick(api.harness.service, queues), { scheduled: 0, retries: 0, relayed: 1 });
      const finished = await done;
      assert.equal(finished.returnvalue, 'sent');
      assert.equal(await status(id), 'sent');
      assert.deepEqual(await recipients(id), ['ada@example.org:sent', 'bob@example.org:sent', 'carol@example.org:sent']);
      assert.deepEqual(await events(id), ['accepted', 'queued', 'sent', 'sent', 'sent']);
      assert.deepEqual(await attempts(id), ['1:smtp:final_reply:sent']);
      const m = (await sql('SELECT sent_at FROM flyttmail.messages WHERE id = $1', [id])).rows[0];
      assert.ok(m.sent_at);

      assert.equal(server.received.length, 1);
      const got = server.received[0];
      assert.equal(got.from, `bounce+${id}@bounces.acme.example`);
      assert.deepEqual(got.to.sort(), ['ada@example.org', 'bob@example.org', 'carol@example.org']);
      assert.doesNotMatch(got.body, /^Bcc:/im);
      assert.doesNotMatch(got.body, /carol@example\.org/);
      assert.match(got.body, new RegExp(`^Message-ID: <${id}@acme\\.example>\\r?$`, 'mi'));
      // Both signatures verify against the published keys.
      const txt: Record<string, string> = { 'fm1._domainkey.acme.example': txtOf(CUSTOMER_KEY), 'fm1._domainkey.mail.flyttmail.test': txtOf(PLATFORM_KEY) };
      const resolver = async (name: string, type: string) => {
        if (type === 'TXT' && txt[name]) return [[txt[name]]];
        throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
      };
      const dkim = await dkimVerify(Buffer.from(`${got.body}\r\n`, 'latin1'), { resolver });
      assert.deepEqual(dkim.results.map((r: { status: { result: string }; signingDomain?: string }) => `${r.status.result}:${r.signingDomain}`), ['pass:acme.example', 'pass:mail.flyttmail.test']);

      // Published once: the next pass has nothing to do, and the same job again is not a second delivery.
      assert.deepEqual(await tick(api.harness.service, queues), { scheduled: 0, retries: 0, relayed: 0 });
      assert.equal(await deliverMessage(deps([stub('again', accept)]), job(o.id, id)), 'not_claimable');
      assert.equal(server.received.length, 1);
    } finally {
      await Promise.all(workers.map((w) => w.close()));
      await server.close();
    }
  });

  test('streams: marketing mail goes to send.marketing only, so it never waits behind transactional (or delays it)', async () => {
    const o = await sender();
    const tx = await send(o.token);
    const mk = await send(o.token, { stream: 'marketing' });
    assert.equal(await relay(), 2);
    const jobsOf = async (s: Stream) => (await queues.get(s)!.getJobs(['waiting', 'delayed', 'active', 'prioritized'])).map((j) => j.data.message_id);
    assert.ok((await jobsOf('transactional')).includes(tx));
    assert.ok(!(await jobsOf('transactional')).includes(mk));
    assert.ok((await jobsOf('marketing')).includes(mk));
    assert.deepEqual([await status(tx), await status(mk)], ['queued', 'queued']);
    for (const q of queues.values()) await q.drain(true);
  });

  test('suppressions: a suppressed address is skipped on the first attempt, the rest are sent; all suppressed → nothing is sent', async () => {
    const o = await sender();
    await sql("INSERT INTO flyttmail.suppressions (organization_id, email, reason) VALUES ($1, 'Ada@Example.org', 'manual')", [o.id]);
    await sql("INSERT INTO flyttmail.suppressions (organization_id, email, reason, stream) VALUES ($1, 'bob@example.org', 'unsubscribe', 'marketing')", [o.id]);
    const id = await send(o.token, { to: ['ada@example.org', 'bob@example.org'] });
    const t = stub('t', accept);
    assert.equal(await deliverMessage(deps([t]), job(o.id, id)), 'sent');
    // Bob's suppression is for marketing only; this is transactional.
    assert.deepEqual(t.calls.map((c) => c.envelope.to), [['bob@example.org']]);
    assert.deepEqual(await recipients(id), ['ada@example.org:suppressed', 'bob@example.org:sent']);

    const only = await send(o.token, { to: 'ada@example.org' });
    const t2 = stub('t', accept);
    assert.equal(await deliverMessage(deps([t2]), job(o.id, only)), 'suppressed');
    assert.equal(t2.calls.length, 0);
    assert.equal(await status(only), 'suppressed');
    assert.deepEqual(await events(only), ['accepted', 'suppressed']);
  });

  test('hard bounce at RCPT TO: that recipient bounces and is suppressed for every stream; the message is bounced', async () => {
    const o = await sender();
    const server = await scriptedServer({ rcpt: () => '550 5.1.1 No such user' });
    try {
      const id = await send(o.token, { to: 'gone@example.org' });
      const t = smtpRelay({ host: '127.0.0.1', port: server.port, secure: false, requireTls: false, heloHostname: 'worker.test', dsn: false });
      assert.equal(await deliverMessage(deps([t]), job(o.id, id)), 'bounced');
      assert.deepEqual(await recipients(id), ['gone@example.org:bounced']);
      assert.deepEqual(await attempts(id), ['1:smtp:rcpt_to:bounced']);
      const s = (await sql('SELECT email, reason, stream, source_message_id FROM flyttmail.suppressions WHERE organization_id = $1', [o.id])).rows;
      assert.deepEqual(s, [{ email: 'gone@example.org', reason: 'hard_bounce', stream: null, source_message_id: id }]);
      assert.equal(server.received.length, 0);
    } finally {
      await server.close();
    }
  });

  test('final reply 5xx (message refused): recipients failed, NOT suppressed (the address is not at fault)', async () => {
    const o = await sender();
    const id = await send(o.token);
    const refuse = stub('t', (env) => ({ outcome: 'answered', stage: 'final_reply', recipients: env.to.map((email) => ({ email, outcome: 'failed', response: '554 spam' })), response: '554 spam', code: '554', providerMessageId: null }));
    assert.equal(await deliverMessage(deps([refuse]), job(o.id, id)), 'failed');
    assert.deepEqual(await recipients(id), ['ada@example.org:failed']);
    assert.equal(Number((await sql('SELECT count(*) FROM flyttmail.suppressions WHERE organization_id = $1', [o.id])).rows[0].count), 0);
  });

  test('deferral: a durable retry row with full jitter; the scheduler promotes it when due; the next attempt delivers', async () => {
    const o = await sender();
    const id = await send(o.token);
    assert.equal(await relay(), 1);
    assert.equal(await deliverMessage(deps([stub('t', deferAll)]), job(o.id, id)), 'deferred');
    assert.equal(await status(id), 'deferred');
    // Until the retry is due, another job for the message (a stalled job redelivered) does not cut the backoff short.
    const early = stub('t', accept);
    assert.equal(await deliverMessage(deps([early]), job(o.id, id)), 'not_claimable');
    assert.equal(early.calls.length, 0);
    assert.deepEqual(await recipients(id), ['ada@example.org:deferred']);
    const r = (await sql("SELECT attempt, run_at, now() AS now, last_error FROM flyttmail.retry_jobs WHERE ref_id = $1 AND kind = 'delivery'", [id])).rows;
    assert.equal(r.length, 1);
    assert.equal(r[0].attempt, 2);
    // First backoff cap is 60 s; random() 0.5 → 30 s.
    const wait = (r[0].run_at.getTime() - r[0].now.getTime()) / 1000;
    assert.ok(wait > 25 && wait <= 31, String(wait));
    const timeline = await api.call('GET', `/v1/emails/${id}/events`, { token: o.token });
    api.conforms('listEmailEvents', 200, timeline.body);
    assert.deepEqual(timeline.body.data.map((e: { type: string }) => e.type), ['email.accepted', 'email.queued', 'email.delivery_delayed']);
    const ev = (await sql("SELECT data FROM flyttmail.email_events WHERE message_id = $1 AND type = 'deferred'", [id])).rows[0].data;
    assert.equal(ev.attempt, 1);
    assert.ok(ev.next_attempt_at);

    // Not due yet: nothing happens.
    assert.equal(await promoteRetries(api.harness.service), 0);
    await sql("UPDATE flyttmail.retry_jobs SET run_at = now() - interval '1 second' WHERE ref_id = $1", [id]);
    assert.equal(await promoteRetries(api.harness.service), 1);
    assert.equal(Number((await sql('SELECT count(*) FROM flyttmail.retry_jobs WHERE ref_id = $1', [id])).rows[0].count), 0);
    assert.equal(await relay(), 1);
    assert.equal(await status(id), 'deferred');
    assert.equal(await deliverMessage(deps([stub('t', accept)]), job(o.id, id)), 'sent');
    assert.deepEqual(await attempts(id), ['1:t:final_reply:deferred', '2:t:final_reply:sent']);
    assert.deepEqual(await recipients(id), ['ada@example.org:sent']);
    for (const q of queues.values()) await q.drain(true);
  });

  test('retries exhausted: the recipient fails, the message fails, a dead letter says why', async () => {
    const o = await sender();
    const id = await send(o.token);
    const d = deps([stub('t', deferAll)], { maxAttempts: 2 });
    assert.equal(await deliverMessage(d, job(o.id, id)), 'deferred');
    await dueNow(id);
    assert.equal(await deliverMessage(d, job(o.id, id)), 'failed');
    assert.equal(Number((await sql('SELECT count(*) FROM flyttmail.retry_jobs WHERE ref_id = $1', [id])).rows[0].count), 0);
    assert.deepEqual(await recipients(id), ['ada@example.org:failed']);
    assert.deepEqual(await deadLetters(id), ['retries exhausted after 2 attempts']);
  });

  test('the duplicate rule: no final reply after the body → delivery_uncertain; no failover, never resent', async () => {
    const o = await sender();
    const id = await send(o.token);
    const first = stub('first', uncertain);
    const second = stub('second', accept);
    assert.equal(await deliverMessage(deps([first, second]), job(o.id, id)), 'delivery_uncertain');
    assert.equal(second.calls.length, 0);
    assert.equal(await status(id), 'delivery_uncertain');
    assert.deepEqual(await attempts(id), ['1:first:final_reply:uncertain']);
    assert.deepEqual(await deadLetters(id), ['delivery_uncertain: no final reply after the body; reconcile before any resend']);
    // The customer sees it as the contract says: status and event delivery_uncertain.
    const got = await api.call('GET', `/v1/emails/${id}`, { token: o.token });
    api.conforms('getEmail', 200, got.body);
    assert.equal(got.body.status, 'delivery_uncertain');
    const timeline = await api.call('GET', `/v1/emails/${id}/events`, { token: o.token });
    api.conforms('listEmailEvents', 200, timeline.body);
    assert.deepEqual(timeline.body.data.map((e: { type: string }) => e.type), ['email.accepted', 'email.delivery_uncertain']);
    // Another job for the same message (a redelivered queue job, a manual retry) sends nothing.
    assert.equal(await deliverMessage(deps([stub('again', accept)]), job(o.id, id)), 'not_claimable');
    assert.deepEqual(await recipients(id), ['ada@example.org:pending']);
  });

  test('failover: only when the transport was unavailable before the body; all unavailable → deferred, never bounced', async () => {
    const o = await sender();
    const id = await send(o.token);
    const down = stub('down', unavailable);
    const up = stub('up', accept);
    assert.equal(await deliverMessage(deps([down, up]), job(o.id, id)), 'sent');
    assert.deepEqual(await attempts(id), ['1:down:connect:deferred', '1:up:final_reply:sent']);

    const id2 = await send(o.token);
    assert.equal(await deliverMessage(deps([stub('a', unavailable), stub('b', unavailable)]), job(o.id, id2)), 'deferred');
    assert.deepEqual(await recipients(id2), ['ada@example.org:deferred']);
    assert.equal(Number((await sql('SELECT count(*) FROM flyttmail.suppressions WHERE organization_id = $1', [o.id])).rows[0].count), 0);
  });

  test('scheduled mail: promoted when due, then relayed', async () => {
    const o = await sender();
    const id = await send(o.token, { scheduled_at: new Date(Date.now() + 3600_000).toISOString() });
    assert.equal(await status(id), 'scheduled');
    assert.equal(await promoteScheduled(api.harness.service), 0);
    await sql("UPDATE flyttmail.scheduled_messages SET send_at = now() - interval '1 second' WHERE message_id = $1", [id]);
    assert.equal(await promoteScheduled(api.harness.service), 1);
    assert.equal(await status(id), 'queued');
    assert.equal(await promoteScheduled(api.harness.service), 0);
    assert.equal(await relay(), 1);
    assert.deepEqual(await events(id), ['accepted', 'scheduled', 'queued']);
    assert.equal(await deliverMessage(deps([stub('t', accept)]), job(o.id, id)), 'sent');
    for (const q of queues.values()) await q.drain(true);
  });

  test('a worker that stopped mid-send: the sweep makes the message delivery_uncertain, with a dead letter', async () => {
    const o = await sender();
    const id = await send(o.token);
    // updated_at is set by a trigger: the age comes from real time.
    await sql("UPDATE flyttmail.messages SET message_status = 'sending' WHERE id = $1", [id]);
    await new Promise((r) => setTimeout(r, 1500));
    const fresh = await send(o.token);
    await sql("UPDATE flyttmail.messages SET message_status = 'sending' WHERE id = $1", [fresh]);
    assert.equal(await sweepAbandoned(api.harness.service, 1), 1);
    assert.deepEqual([await status(id), await status(fresh)], ['delivery_uncertain', 'sending']);
    assert.deepEqual(await deadLetters(id), ['delivery_uncertain: a worker stopped mid-send; reconcile before any resend']);
  });

  test('organizations: suspended → held (left queued, the job waits); closed → failed, nothing sent', async () => {
    const o = await sender();
    const id = await send(o.token);
    await relay();
    await sql("UPDATE flyttmail.organizations SET status = 'suspended' WHERE id = $1", [o.id]);
    const t = stub('t', accept);
    assert.equal(await deliverMessage(deps([t]), job(o.id, id)), 'held');
    assert.equal(await status(id), 'queued');

    // Through the queue: the job is put back, delayed, not failed.
    const workers = startWorkers(deps([t]), { connection: redisOptions(redisUrl!), streams: ['transactional'], concurrency: {}, holdMs: 3600_000, prefix });
    try {
      const q = queues.get('transactional')!;
      for (let i = 0; i < 100 && (await q.getDelayedCount()) === 0; i++) await new Promise((r) => setTimeout(r, 50));
      const delayed = await q.getDelayed();
      assert.ok(delayed.some((j) => j.data.message_id === id));
      assert.equal(await q.getFailedCount(), 0);
    } finally {
      await Promise.all(workers.map((w) => w.close()));
    }
    assert.equal(t.calls.length, 0);

    await sql("UPDATE flyttmail.organizations SET status = 'closed' WHERE id = $1", [o.id]);
    assert.equal(await deliverMessage(deps([t]), job(o.id, id)), 'failed');
    assert.deepEqual(await recipients(id), ['ada@example.org:failed']);
    assert.equal(t.calls.length, 0);
    for (const q of queues.values()) await q.obliterate({ force: true });
  });

  test('not claimable: canceled and already-sent messages are left alone; an unknown message is missing', async () => {
    const o = await sender();
    const id = await send(o.token, { scheduled_at: new Date(Date.now() + 3600_000).toISOString() });
    assert.equal((await api.call('POST', `/v1/emails/${id}/cancel`, { token: o.token })).status, 200);
    const t = stub('t', accept);
    assert.equal(await deliverMessage(deps([t]), job(o.id, id)), 'not_claimable');
    assert.equal(await deliverMessage(deps([t]), job(o.id, '01900000-0000-7000-8000-000000000000')), 'missing');
    // Another organization's id with this message: missing, not delivered.
    const other = await sender();
    const mine = await send(o.token);
    assert.equal(await deliverMessage(deps([t]), job(other.id, mine)), 'missing');
    assert.equal(t.calls.length, 0);
  });

  test('content gone: the message fails with a dead letter; a secret store error puts the message back and retries', async () => {
    const o = await sender();
    const id = await send(o.token);
    const ref = (await sql('SELECT content_ref FROM flyttmail.messages WHERE id = $1', [id])).rows[0].content_ref;
    await new LocalContentStore(api.contentDir).delete([ref]);
    assert.equal(await deliverMessage(deps([stub('t', accept)]), job(o.id, id)), 'failed');
    assert.deepEqual(await deadLetters(id), ['cannot build the message: its content is gone']);

    const id2 = await send(o.token);
    await relay();
    const broken = deps([stub('t', accept)], { secrets: { field: async () => Promise.reject(new Error('secret store unreachable')) } });
    await assert.rejects(deliverMessage(broken, job(o.id, id2)), /secret store unreachable/);
    assert.equal(await status(id2), 'queued');
    assert.equal(await deliverMessage(deps([stub('t', accept)]), job(o.id, id2)), 'sent');
    for (const q of queues.values()) await q.drain(true);
  });
});
