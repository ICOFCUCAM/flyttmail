// The SMTP relay transport: how each way a session can end is classified. The duplicate rule (plan §3.5, AC-2.02)
// rests on this: only an attempt that ended before the body may be tried again elsewhere.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logTransport, smtpRelay, type AttemptResult } from '../src/transports.ts';
import { scriptedServer, type Script } from './smtp-script.ts';

const RAW = Buffer.from('From: a@acme.example\r\nTo: x@example.org\r\nSubject: t\r\n\r\n' + 'body line\r\n'.repeat(2000));
const envelope = (to = ['x@example.org']) => ({ from: 'bounce+m1@bounces.acme.example', to, envelopeId: 'm1' });
const relay = (port: number, extra: Partial<Parameters<typeof smtpRelay>[0]> = {}) =>
  smtpRelay({ host: '127.0.0.1', port, secure: false, requireTls: false, heloHostname: 'worker.test', dsn: false, timeouts: { connection: 2000, greeting: 2000, socket: 2000 }, ...extra });

let pipelining = true;
async function attempt(script: Script, to?: string[], extra?: Partial<Parameters<typeof smtpRelay>[0]>) {
  const server = await scriptedServer({ pipelining, ...script });
  try {
    const result = await relay(server.port, extra).send(RAW, envelope(to));
    return { result, server };
  } finally {
    await server.close();
  }
}

const brief = (r: AttemptResult) => (r.outcome === 'answered' ? { outcome: r.outcome, stage: r.stage, recipients: r.recipients.map((x) => `${x.email}:${x.outcome}`) } : { outcome: r.outcome, stage: r.stage });

for (const mode of [true, false]) describe(`smtp relay: classification by stage (${mode ? 'with' : 'without'} PIPELINING)`, () => {
  before(() => {
    pipelining = mode;
  });
  test('accepted: answered after the final reply, with the queue id as the response', async () => {
    const { result, server } = await attempt({}, ['x@example.org', 'Y@Example.org']);
    assert.deepEqual(brief(result), { outcome: 'answered', stage: 'final_reply', recipients: ['x@example.org:accepted', 'y@example.org:accepted'] });
    assert.match(result.response, /queued as TESTQ1/);
    assert.equal(server.received.length, 1);
    assert.equal(server.received[0].from, 'bounce+m1@bounces.acme.example');
  });

  test('RCPT TO: 5xx bounces that address, 4xx defers it, the rest are accepted', async () => {
    const { result, server } = await attempt({ rcpt: (a) => (a.startsWith('gone') ? '550 5.1.1 No such user' : a.startsWith('busy') ? '450 4.2.1 Try later' : '250 Ok') }, [
      'ok@example.org',
      'gone@example.org',
      'busy@example.org',
    ]);
    assert.deepEqual(brief(result), { outcome: 'answered', stage: 'final_reply', recipients: ['ok@example.org:accepted', 'gone@example.org:bounced', 'busy@example.org:deferred'] });
    assert.ok(result.outcome === 'answered');
    assert.match(result.recipients[1].response, /No such user/);
    assert.deepEqual(server.received[0].to, ['ok@example.org']);
  });

  test('RCPT TO: every address refused is answered per address, and no body is sent', async () => {
    const { result, server } = await attempt({ rcpt: (a) => (a.startsWith('gone') ? '550 5.1.1 No such user' : '451 4.3.0 Greylisted') }, ['gone@example.org', 'grey@example.org']);
    assert.deepEqual(brief(result), { outcome: 'answered', stage: 'rcpt_to', recipients: ['gone@example.org:bounced', 'grey@example.org:deferred'] });
    // Pipelined DATA is answered 354, and nodemailer ends it empty: no body reaches the server.
    assert.equal(server.received.length, 0);
  });

  test('final reply 5xx: the message is refused (failed, not bounced: the address is not at fault)', async () => {
    const { result } = await attempt({ afterBody: '554 5.7.1 Message rejected as spam' });
    assert.deepEqual(brief(result), { outcome: 'answered', stage: 'final_reply', recipients: ['x@example.org:failed'] });
    assert.match(result.response, /rejected as spam/);
  });

  test('final reply 4xx: deferred', async () => {
    const { result } = await attempt({ afterBody: '451 4.7.1 Try again later' });
    assert.deepEqual(brief(result), { outcome: 'answered', stage: 'final_reply', recipients: ['x@example.org:deferred'] });
  });

  test('connection lost after the whole body, before the final reply: uncertain (never resent)', async () => {
    const { result } = await attempt({ afterBody: 'drop' });
    assert.deepEqual(brief(result), { outcome: 'uncertain', stage: 'final_reply' });
  });

  test('connection lost in the middle of the body: uncertain', async () => {
    const { result } = await attempt({ dropMidBody: 1000 });
    // The client may have written the rest into its socket already (stage final_reply) or not (body): uncertain either way.
    assert.equal(result.outcome, 'uncertain');
    assert.ok(['body', 'final_reply'].includes(result.stage), result.stage);
  });

  test('DATA command refused or dropped, before any body: unavailable', async () => {
    const refused = await attempt({ data: '554 5.5.1 No valid recipients' });
    assert.equal(refused.result.outcome, 'unavailable');
    assert.equal(refused.result.stage, 'data');
    const dropped = await attempt({ data: 'drop' });
    assert.deepEqual(brief(dropped.result), { outcome: 'unavailable', stage: 'data' });
  });

  test('MAIL FROM refused (5xx): unavailable, the relay refusing us is never a bounce', async () => {
    const { result } = await attempt({ mail: '553 5.7.1 Sender not allowed' });
    assert.deepEqual(brief(result), { outcome: 'unavailable', stage: 'mail_from' });
    assert.equal(result.code, '553');
  });

  test('nothing listening: unavailable at connect', async () => {
    const s = net.createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    const port = (s.address() as net.AddressInfo).port;
    await new Promise<void>((r) => s.close(() => r()));
    const result = await relay(port).send(RAW, envelope());
    assert.deepEqual(brief(result), { outcome: 'unavailable', stage: 'connect' });
  });

  test('DSN: the message id is the envelope id, and every outcome is asked for', async () => {
    const { server } = await attempt({}, undefined, { dsn: true });
    assert.ok(server.commands.some((c) => /^MAIL FROM:<bounce\+m1@bounces\.acme\.example>.*ENVID=m1/i.test(c)), server.commands.join('\n'));
    assert.ok(server.commands.some((c) => /^RCPT TO:<x@example\.org>.*NOTIFY=SUCCESS,FAILURE,DELAY/i.test(c)), server.commands.join('\n'));
  });
});

describe('log transport', () => {
  let dir: string;
  after(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });
  test('writes the message to <id>.eml and accepts every recipient', async () => {
    dir = await mkdtemp(join(tmpdir(), 'fm-log-'));
    const r = await logTransport(dir).send(RAW, envelope(['a@example.org', 'b@example.org']));
    assert.deepEqual(brief(r), { outcome: 'answered', stage: 'final_reply', recipients: ['a@example.org:accepted', 'b@example.org:accepted'] });
    assert.deepEqual(await readFile(join(dir, 'm1.eml')), RAW);
  });
});
