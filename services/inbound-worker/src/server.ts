// The inbound worker's HTTP endpoint for the MTA's pipe (infrastructure/mta/files/dsn-forward):
//   POST /feedback/mta/{token}?rcpt=<envelope recipient>, Content-Type message/rfc822, body = the piped message.
// The pipe drops the message on 2xx and on 400/413/415/422, and keeps it for a retry on anything else, so a wrong
// token (404), a database outage (503) or a crash (500) loses no report. On 2xx it forwards a message to fbl@ that
// came back "ignored" (a provider's sign-up confirmation, say) to the ops mailbox.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type pg from 'pg';
import { applyMtaFeedback } from './feedback.ts';

export interface FeedbackServerOptions {
  pool: pg.Pool;
  /** The secret path segment the MTA hosts are given (MTA_FEEDBACK_TOKEN); at least 32 characters. */
  token: string;
  /** Largest message accepted; default 10 MB, as the prototype. */
  maxBytes?: number;
  log?: (line: string) => void;
  /** Header names that carry the email's id in a complaint's original (HEADER_PREFIX's first). Default: X-Flyttmail-Id. */
  idHeaders?: string[];
}

const digest = (s: string) => createHash('sha256').update(s).digest();

export function feedbackServer(o: FeedbackServerOptions): Server {
  if (o.token.length < 32) throw new Error('MTA_FEEDBACK_TOKEN must be at least 32 characters');
  const expected = digest(o.token);
  const maxBytes = o.maxBytes ?? 10 * 1024 * 1024;
  const log = o.log ?? ((l: string) => console.log(l));
  const send = (res: ServerResponse, status: number, body?: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(body === undefined ? undefined : JSON.stringify(body));
  };
  const read = (req: IncomingMessage) =>
    new Promise<string | null>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      // Past the limit the rest is read and dropped, so the 413 still reaches the pipe.
      req.on('data', (c: Buffer) => {
        size += c.length;
        if (size <= maxBytes) chunks.push(c);
      });
      req.on('end', () => resolve(size > maxBytes ? null : Buffer.concat(chunks).toString('utf8')));
      req.on('error', reject);
    });

  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://inbound');
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
      const m = url.pathname.match(/^\/feedback\/mta\/([^/]+)$/);
      // Not found, whatever is wrong: the path does not say whether a token exists.
      if (req.method !== 'POST' || !m || !timingSafeEqual(digest(m[1]!), expected)) return send(res, 404, { error: 'not_found' });
      if (!/^message\/rfc822\b/i.test(req.headers['content-type'] ?? '')) return send(res, 415, { error: 'a message/rfc822 body is required' });
      const rcpt = url.searchParams.get('rcpt');
      if (!rcpt) return send(res, 400, { error: 'rcpt is required' });
      const raw = await read(req);
      if (raw === null) return send(res, 413, { error: `larger than ${maxBytes} bytes` });
      if (raw.length === 0) return send(res, 400, { error: 'empty body' });
      const result = await applyMtaFeedback(o.pool, rcpt, raw, o.idHeaders);
      if (result.outcome === 'ignored') log(`feedback ignored: ${result.reason}`);
      return send(res, 200, result);
    } catch (err) {
      log(`feedback failed: ${(err as Error).message}`);
      // The MTA keeps the message and retries.
      if (!res.headersSent) send(res, 503, { error: 'temporarily unavailable' });
    }
  });
}
