// Stand-in for a recipient's mail server in test/e2e.sh. Accepts mail for any address except
// gone@inbox.test (550 5.1.1), writes each message to $SINK_DIR, and checks its DKIM signature
// with mailauth when MAILAUTH_PATH points at it (the DKIM key comes from $DKIM_TXT_FILE:
// "<name> <TXT value>", as the FlyttMail API lists it for the domain).
import { SMTPServer } from 'smtp-server';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = process.env.SINK_DIR ?? '/tmp/fm-sink';
mkdirSync(dir, { recursive: true });
let n = 0;

async function dkim(raw: Buffer): Promise<string> {
  if (!process.env.MAILAUTH_PATH || !process.env.DKIM_TXT_FILE) return 'not checked (mailauth not installed)';
  const [name, ...rest] = readFileSync(process.env.DKIM_TXT_FILE, 'utf8').trim().split(' ');
  const txt = rest.join(' ');
  const { dkimVerify } = await import(pathToFileURL(join(process.env.MAILAUTH_PATH, 'lib/dkim/verify.js')).href).catch(async () =>
    import(pathToFileURL(join(process.env.MAILAUTH_PATH!, 'lib/mailauth.js')).href).then((m) => ({ dkimVerify: m.dkimVerify ?? m.default?.dkimVerify })),
  );
  const resolver = async (q: string, type: string) => {
    if (type === 'TXT' && q === name) return [[txt]];
    throw Object.assign(new Error('ENOTFOUND'), { code: 'ENOTFOUND' });
  };
  const res = await dkimVerify(raw, { resolver });
  return res.results.map((r: { status: { result: string }; signingDomain: string }) => `${r.status.result} (d=${r.signingDomain})`).join(', ') || 'none';
}

const server = new SMTPServer({
  authOptional: true,
  hideDSN: true, // like most large providers: Postfix then reports "relayed"
  onRcptTo(a, _s, cb) {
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
      writeFileSync(`${file}.json`, JSON.stringify({ mailFrom: session.envelope.mailFrom && session.envelope.mailFrom.address, rcptTo: session.envelope.rcptTo.map((r) => r.address), tls: Boolean(session.secure), dkim: result }));
      cb();
    });
  },
});
server.listen(Number(process.env.SINK_PORT ?? 2526), '127.0.0.1', () => console.log('sink ready'));
