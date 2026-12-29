import Fastify, { type FastifyInstance } from 'fastify';
import { readdirSync, readFileSync } from 'node:fs';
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

  // The homepage at /, the customer console at /console, and their shared brand files under /assets/
  // (stylesheet, theme switch, self-hosted fonts). Nothing is loaded from another site.
  const page = (file: string) => readFileSync(fileURLToPath(new URL(`../public/${file}`, import.meta.url)), 'utf8');
  const TYPES: Record<string, string> = { '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.woff2': 'font/woff2', '.txt': 'text/plain; charset=utf-8' };
  const assets = new Map<string, { type: string; body: Buffer }>();
  for (const name of ['brand.css', 'theme.js', ...readdirSync(fileURLToPath(new URL('../public/assets/fonts', import.meta.url))).map((f) => `fonts/${f}`)]) {
    const type = TYPES[name.slice(name.lastIndexOf('.'))];
    if (type) assets.set(name, { type, body: readFileSync(fileURLToPath(new URL(`../public/assets/${name}`, import.meta.url))) });
  }
  app.get('/assets/*', async (req, reply) => {
    const asset = assets.get((req.params as { '*': string })['*']);
    if (!asset) throw new ApiError(404, 'not_found', 'Not found');
    return reply.type(asset.type).header('cache-control', 'public, max-age=3600').send(asset.body);
  });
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
