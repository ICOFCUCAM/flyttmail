// Stand-in for a recipient's mail server in test/e2e.sh. Accepts mail for any address except
// gone@inbox.test (550 5.1.1), writes each message to $SINK_DIR, and checks every DKIM signature
// with mailauth (a prototype dev dependency) against the TXT records in $DKIM_TXT_FILE, one
// "<name> <value>" per line: the customer domain's and FlyttMail's own, as the API lists them.
import { SMTPServer } from 'smtp-server';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { dkimVerify } from 'mailauth/lib/dkim/verify.js';

const dir = process.env.SINK_DIR ?? '/tmp/fm-sink';
mkdirSync(dir, { recursive: true });
let n = 0;

async function dkim(raw: Buffer): Promise<string> {
  const txt = new Map<string, string>();
  for (const line of readFileSync(process.env.DKIM_TXT_FILE ?? '/dev/null', 'utf8').split('\n')) {
    const i = line.indexOf(' ');
    if (i > 0) txt.set(line.slice(0, i), line.slice(i + 1).trim());
  }
  const resolver = async (q: string, type: string) => {
    const v = txt.get(q);
    if (type === 'TXT' && v) return [[v]];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  };
  const res = await dkimVerify(raw, { resolver });
  return res.results.map((r) => `${r.status.result} (d=${r.signingDomain})`).join(', ') || 'none';
}

const server = new SMTPServer({
  authOptional: true,
  hideDSN: true, // like most large providers: Postfix then reports "relayed"
  onRcptTo(a, s, cb) {
    console.log(`rcpt ${a.address} from ${s.remoteAddress} helo ${s.hostNameAppearsAs}`);
    if (a.address.toLowerCase() === 'gone@inbox.test') return cb(Object.assign(new Error('5.1.1 <gone@inbox.test>: user unknown'), { responseCode: 550 }));
    cb();
  },
  onData(stream, session, cb) {
    const chunks: Buffer[] = [];
    stream.on('data', (c: Buffer) => chunks.push(c));
    stream.on('end', async () => {
      const raw = Buffer.concat(chunks);
      const file = join(dir, `msg-${++n}.eml`);
      writeFileSync(file, raw);
      const result = await dkim(raw).catch((e) => `error: ${(e as Error).message}`);
      writeFileSync(`${file}.json`, JSON.stringify({ mailFrom: session.envelope.mailFrom && session.envelope.mailFrom.address, rcptTo: session.envelope.rcptTo.map((r) => r.address), tls: Boolean(session.secure), remote: session.remoteAddress, helo: session.hostNameAppearsAs, dkim: result }));
      cb();
    });
  },
});
server.listen(Number(process.env.SINK_PORT ?? 2526), '127.0.0.1', () => console.log('sink ready'));
