import { readFileSync } from 'node:fs';
import pg from 'pg';
import { LocalContentStore } from '@flyttmail/content-store';
import { redisOptions, STREAMS, type Stream } from '@flyttmail/queues';
import { LocalSecretStore, mailBrandFromEnv, OpenBaoProvider, SecretResolver, type SecretStore } from '@flyttmail/shared-security';
import { loadWarmupSettings, systemResolver } from '@flyttmail/warmup';
import { logTransport, smtpRelay, startWorkers, type Transport } from './index.ts';

// Delivery worker process. Configuration from the environment; secrets (database and SMTP passwords, secret-store
// credentials) come from the deployment's secret injection, never from the repository.
const env = process.env;
const required = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const role = env.DATABASE_ROLE;
if (role && !/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error('DATABASE_ROLE is not a plain role name');
const pool = new pg.Pool({ connectionString: required('DATABASE_URL'), max: Number(env.DATABASE_POOL ?? 10), options: ['-c search_path=flyttmail,pg_temp', ...(role ? [`-c role=${role}`] : [])].join(' ') });
pool.on('error', (err) => console.warn(`idle database connection lost: ${err.message}`));

const stores: SecretStore[] = [];
if (env.OPENBAO_ADDR) {
  stores.push(
    new OpenBaoProvider({
      address: env.OPENBAO_ADDR,
      auth: { method: 'approle', roleId: required('OPENBAO_ROLE_ID'), secretId: required('OPENBAO_SECRET_ID') },
      kvMount: env.OPENBAO_KV_MOUNT,
      transitMount: env.OPENBAO_TRANSIT_MOUNT,
    }),
  );
}
if (env.LOCAL_SECRETS_FILE) {
  stores.push(new LocalSecretStore({ file: env.LOCAL_SECRETS_FILE, masterKeys: { k1: Buffer.from(required('LOCAL_SECRETS_KEY'), 'base64') }, currentKeyId: 'k1' }));
}

const transports: Transport[] = (env.TRANSPORTS ?? 'log').split(',').map((name) => {
  switch (name.trim()) {
    case 'smtp':
      return smtpRelay({
        host: required('SMTP_HOST'),
        port: Number(env.SMTP_PORT ?? 587),
        secure: env.SMTP_SECURE === 'true',
        requireTls: env.SMTP_REQUIRE_TLS !== 'false',
        user: env.SMTP_USER,
        password: env.SMTP_PASSWORD,
        heloHostname: required('HELO_HOSTNAME'),
        dsn: env.SMTP_DSN === 'true',
        ca: env.SMTP_CA_FILE ? readFileSync(env.SMTP_CA_FILE) : undefined,
      });
    case 'relay':
      // A fallback relay (a third party, if D-23 keeps one): takes the mail the own IPs' warm-up limits cannot.
      return smtpRelay({
        name: 'relay',
        host: required('RELAY_SMTP_HOST'),
        port: Number(env.RELAY_SMTP_PORT ?? 587),
        secure: env.RELAY_SMTP_SECURE === 'true',
        requireTls: env.RELAY_SMTP_REQUIRE_TLS !== 'false',
        user: env.RELAY_SMTP_USER,
        password: env.RELAY_SMTP_PASSWORD,
        heloHostname: required('HELO_HOSTNAME'),
        dsn: false,
      });
    case 'log':
      return logTransport(env.LOG_TRANSPORT_DIR ?? 'data/outbox');
    default:
      throw new Error(`unknown transport ${name}`);
  }
});

for (const [i, t] of transports.entries()) if (transports.findIndex((x) => x.name === t.name) !== i) throw new Error(`TRANSPORTS: ${t.name} is named twice`);

// IP warm-up (packages/warmup). Sending from FlyttMail's own MTA in production without it is refused: a new IP that
// sends its full volume on day one is blocked for weeks. WARMUP_TRANSPORTS=none opts out explicitly, once warm.
const warmup = loadWarmupSettings(env, transports.map((t) => t.name));
if (env.NODE_ENV === 'production' && transports.some((t) => t.name === 'smtp') && env.SMTP_DSN === 'true' && env.WARMUP_TRANSPORTS === undefined) {
  throw new Error("Set WARMUP_TRANSPORTS (e.g. \"smtp\") when sending from FlyttMail's own MTA, or \"none\" once its IPs are warm");
}

const streams = (env.STREAMS ?? STREAMS.join(',')).split(',').map((s) => s.trim()) as Stream[];
for (const s of streams) if (!STREAMS.includes(s)) throw new Error(`unknown stream ${s}`);
const workers = startWorkers(
  {
    pool,
    store: new LocalContentStore(env.CONTENT_DIR ?? 'data/content'),
    secrets: new SecretResolver(stores),
    transports,
    brand: mailBrandFromEnv(env),
    platformDkim: env.PLATFORM_DKIM_DOMAIN ? { domain: env.PLATFORM_DKIM_DOMAIN, selector: required('PLATFORM_DKIM_SELECTOR'), keyRef: required('PLATFORM_DKIM_KEY_REF') } : undefined,
    maxAttempts: Number(env.MAX_ATTEMPTS ?? 8),
    warmup: warmup.transports.length > 0 ? { settings: warmup, resolver: systemResolver() } : undefined,
  },
  { connection: redisOptions(required('REDIS_URL')), streams, concurrency: { transactional: Number(env.CONCURRENCY_TRANSACTIONAL ?? 10), marketing: Number(env.CONCURRENCY_MARKETING ?? 5) } },
);
for (const w of workers) w.on('failed', (job, err) => console.error(`job ${job?.id} failed: ${err.message}`));
const stop = async () => {
  await Promise.all(workers.map((w) => w.close()));
  await pool.end();
};
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void stop());
