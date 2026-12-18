// SMTP relay: customers (and legacy apps) can submit mail over SMTP instead of the REST API.
// Username: anything (e.g. "flyttmail"); password: an API key. Messages enter the same pipeline
// (validation, screening, quotas, queue) as POST /v1/emails.
import { SMTPServer, type SMTPServerOptions } from 'smtp-server';
import { simpleParser, type AddressObject } from 'mailparser';
import { readFileSync } from 'node:fs';
import type { DB } from './db.ts';
import type { Config } from './config.ts';
import { transaction } from './db.ts';
import { authenticateToken, requireFeature, type AuthContext } from './auth.ts';
import { ApiError } from './lib/util.ts';
import { insertEmail, prepareEmail, reserveQuota } from './services/emails.ts';

function addressList(a: AddressObject | AddressObject[] | undefined): string[] {
  if (!a) return [];
  return (Array.isArray(a) ? a : [a]).flatMap((x) => x.value.map((v) => (v.name ? `${v.name} <${v.address}>` : (v.address ?? ''))));
}

function smtpError(err: unknown): Error & { responseCode: number } {
  const e = new Error(err instanceof Error ? err.message : String(err)) as Error & { responseCode: number };
  const status = err instanceof ApiError ? err.statusCode : 500;
  e.responseCode = status === 429 ? 452 : status >= 500 ? 451 : status === 401 ? 535 : 550;
  return e;
}

export function createSmtpRelay(db: DB, config: Config, tls?: { key: string; cert: string }): SMTPServer {
  const options: SMTPServerOptions = {
    name: config.heloHostname,
    banner: 'Flyttmail SMTP relay',
    authMethods: ['PLAIN', 'LOGIN'],
    authOptional: false,
    size: 25 * 1024 * 1024,
    // Without a certificate, only allow plaintext AUTH outside production.
    allowInsecureAuth: !tls && process.env.NODE_ENV !== 'production',
    disabledCommands: tls ? [] : ['STARTTLS'],
    ...(tls ? { key: tls.key, cert: tls.cert } : {}),
    onAuth(auth, session, cb) {
      try {
        const ctx = authenticateToken(db, auth.password ?? '', { method: 'POST', ip: session.remoteAddress }, 'sending');
        cb(null, { user: ctx });
      } catch (err) {
        cb(smtpError(err));
      }
    },
    onData(stream, session, cb) {
      const auth = session.user as unknown as AuthContext;
      simpleParser(stream)
        .then((parsed) => {
          const to = addressList(parsed.to);
          const cc = addressList(parsed.cc);
          const headerRcpts = new Set([...to, ...cc].map((a) => (a.match(/<([^>]+)>/)?.[1] ?? a).toLowerCase()));
          const bcc = session.envelope.rcptTo.map((r) => r.address.toLowerCase()).filter((r) => !headerRcpts.has(r));
          const prepared = prepareEmail(
            db,
            config,
            auth.accountId,
            {
              from: parsed.from?.text ?? (session.envelope.mailFrom ? session.envelope.mailFrom.address : ''),
              to: to.length ? to : bcc.splice(0),
              cc,
              bcc,
              reply_to: addressList(parsed.replyTo),
              subject: parsed.subject ?? '(no subject)',
              html: typeof parsed.html === 'string' ? parsed.html : undefined,
              text: parsed.text,
              attachments: parsed.attachments.map((a) => ({ filename: a.filename ?? 'attachment', content: a.content.toString('base64'), content_type: a.contentType })),
              tags: [{ name: 'source', value: 'smtp' }],
            },
            auth.domainId,
          );
          if (prepared.scheduledAt) requireFeature(auth, 'scheduling');
          transaction(db, () => {
            reserveQuota(db, auth.accountId, auth.plan, 1);
            insertEmail(db, auth.accountId, prepared);
          });
          cb(null, `Queued as ${prepared.id}`);
        })
        .catch((err) => cb(smtpError(err)));
    },
  };
  return new SMTPServer(options);
}

export function loadTls(): { key: string; cert: string } | undefined {
  const key = process.env.SMTP_TLS_KEY;
  const cert = process.env.SMTP_TLS_CERT;
  return key && cert ? { key: readFileSync(key, 'utf8'), cert: readFileSync(cert, 'utf8') } : undefined;
}
