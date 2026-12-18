import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { DB } from './db.ts';
import type { Config } from './config.ts';
import { ApiError } from './lib/util.ts';
import { systemResolver, type DnsResolver } from './services/domains.ts';
import type { CertFetcher } from './services/sns.ts';
import { emailRoutes } from './routes/emails.ts';
import { platformRoutes } from './routes/platform.ts';
import { contentRoutes } from './routes/content.ts';
import { publicRoutes } from './routes/public.ts';
import { adminRoutes } from './routes/admin.ts';

export interface AppContext {
  db: DB;
  config: Config;
  resolver: DnsResolver;
  snsCertFetcher?: CertFetcher;
  snsTrustCertUrl?: (url: string) => boolean;
}

export function buildServer(ctx: Omit<AppContext, 'resolver'> & { resolver?: DnsResolver; logger?: boolean }): FastifyInstance {
  const app = Fastify({ logger: ctx.logger ?? false, bodyLimit: 40 * 1024 * 1024, trustProxy: true });
  const full: AppContext = { ...ctx, resolver: ctx.resolver ?? systemResolver };

  // SNS posts JSON with Content-Type text/plain.
  app.addContentTypeParser('text/plain', { parseAs: 'string' }, (_req, body, done) => done(null, body));
  // RFC 8058 one-click unsubscribe posts a form body.
  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_req, body, done) => done(null, body));

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof ApiError) return reply.code(err.statusCode).send({ error: { code: err.code, message: err.message } });
    const e = err as { statusCode?: number; message: string };
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: { code: 'bad_request', message: e.message } });
    req.log.error(err);
    return reply.code(500).send({ error: { code: 'internal_error', message: 'Something went wrong' } });
  });

  // The homepage at /, the customer console at /console (both self-contained pages: nothing loaded from elsewhere).
  const page = (file: string) => readFileSync(fileURLToPath(new URL(`../public/${file}`, import.meta.url)), 'utf8');
  const csp = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'";
  const home = page('home.html');
  const dashboard = page('index.html');
  app.get('/', async (_req, reply) => reply.type('text/html').header('content-security-policy', csp).send(home));
  app.get('/console', async (_req, reply) => reply.type('text/html').header('content-security-policy', csp).send(dashboard));

  emailRoutes(app, full);
  platformRoutes(app, full);
  contentRoutes(app, full);
  publicRoutes(app, full);
  adminRoutes(app, full);
  return app;
}
