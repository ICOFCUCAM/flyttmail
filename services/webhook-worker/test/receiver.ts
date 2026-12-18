// A webhook receiver for tests: an HTTPS server with a throwaway certificate for a test host name, recording every
// request and answering as the test says. Exported as @flyttmail/webhook-worker/testing.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A self-signed certificate for `host` (openssl), valid one day. */
export function selfSigned(host: string): { key: string; cert: string } {
  const dir = mkdtempSync(join(tmpdir(), 'fm-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', `/CN=${host}`, '-addext', `subjectAltName=DNS:${host}`, '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem')], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'k.pem'), 'utf8'), cert: readFileSync(join(dir, 'c.pem'), 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export interface Received {
  path: string;
  headers: Record<string, string>;
  body: string;
}

export interface Receiver {
  host: string;
  port: number;
  /** https://<host>:<port><path> */
  url(path?: string): string;
  cert: string;
  received: Received[];
  /** What the next requests get: a status (default 200), a delay before answering, or a redirect. */
  answer: (r: Received) => { status: number; delayMs?: number; location?: string };
  close(): Promise<void>;
}

export async function receiver(host = 'hooks.test'): Promise<Receiver> {
  const tls = selfSigned(host);
  const r = { received: [] as Received[], answer: (_: Received) => ({ status: 200 }) as { status: number; delayMs?: number; location?: string } };
  const server: Server = createServer(tls, (req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const got: Received = { path: req.url ?? '', headers: Object.fromEntries(Object.entries(req.headers).map(([k, v]) => [k, String(v)])), body: Buffer.concat(chunks).toString('utf8') };
      r.received.push(got);
      const a = r.answer(got);
      const reply = () => {
        res.writeHead(a.status, a.location ? { location: a.location } : {});
        res.end('ok');
      };
      if (a.delayMs) setTimeout(reply, a.delayMs).unref();
      else reply();
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const port = (server.address() as AddressInfo).port;
  return Object.assign(r, {
    host,
    port,
    cert: tls.cert,
    url: (path = '/hook') => `https://${host}:${port}${path}`,
    close: () => new Promise<void>((ok) => {
      server.closeAllConnections();
      server.close(() => ok());
    }),
  }) as Receiver;
}
