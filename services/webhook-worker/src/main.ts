import pg from 'pg';
import { LocalSecretStore, OpenBaoProvider, SecretResolver, type SecretStore } from '@flyttmail/shared-security';
import { startWebhookWorker } from './index.ts';

// Webhook worker process. Configuration from the environment; the database password and the secret-store
// credentials come from the deployment's secret injection, never from the repository.
const env = process.env;
const required = (k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`${k} is not set`);
  return v;
};
const allowPrivate = env.WEBHOOK_ALLOW_PRIVATE_NETWORKS === 'true';
if (allowPrivate && env.NODE_ENV === 'production') throw new Error('WEBHOOK_ALLOW_PRIVATE_NETWORKS is for development only and is refused in production');
const role = env.DATABASE_ROLE;
if (role && !/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error('DATABASE_ROLE is not a plain role name');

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
if (stores.length === 0) throw new Error('No secret store: set OPENBAO_ADDR (or LOCAL_SECRETS_FILE for a self-hosted install)');

const pool = new pg.Pool({ connectionString: required('DATABASE_URL'), max: Number(env.DATABASE_POOL ?? 5), options: ['-c search_path=flyttmail,pg_temp', ...(role ? [`-c role=${role}`] : [])].join(' ') });
pool.on('error', (err) => console.warn(`idle database connection lost: ${err.message}`));

const worker = startWebhookWorker(
  { pool, secrets: new SecretResolver(stores), http: { allowPrivateNetworks: allowPrivate }, batchSize: Number(env.WEBHOOK_BATCH ?? 20), maxAttempts: Number(env.WEBHOOK_MAX_ATTEMPTS ?? 8) },
  Number(env.WEBHOOK_POLL_MS ?? 1000),
);
const stop = async () => {
  await worker.stop();
  await pool.end();
};
for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => void stop());
