// API settings from the environment. Secrets (database passwords, ADMIN_TOKEN) come from the secret store
// (D-06) through the deployment's environment; they are never written to the repository.
import { loadWarmupSettings, type WarmupSettings } from '@flyttmail/warmup';

export interface ApiConfig {
  port: number;
  host: string;
  /** flyttmail_app: every request path, always under row-level security. */
  databaseUrl: string;
  /** Optional role to switch to after login (a login role that is a member of flyttmail_app). */
  databaseAppRole?: string;
  /** flyttmail_service: only operator provisioning (creating organizations), which RLS cannot allow. */
  serviceDatabaseUrl: string;
  databaseServiceRole?: string;
  /** Enables /admin/* when set (at least 32 characters). */
  adminToken?: string;
  /** API tokens start fm_live_ in production and fm_test_ elsewhere. */
  tokenEnvironment: 'live' | 'test';
  /** Largest request body; sends carry base64 attachments. */
  bodyLimitBytes: number;
  /** Local content store for message bodies and attachments, until object storage (I-03). */
  contentDir: string;
  /** Link domains that make a send fail content screening (and their subdomains). */
  blockedLinkDomains: string[];
  /** IP warm-up, for the operator routes (/admin/warmup, /admin/ip-pools): the same WARMUP_* as the delivery worker. */
  warmup?: WarmupSettings;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ApiConfig {
  const production = env.NODE_ENV === 'production';
  const required = (name: string) => {
    const v = env[name];
    if (!v) throw new Error(`${name} is not set`);
    return v;
  };
  const config: ApiConfig = {
    port: Number(env.PORT ?? 3000),
    host: env.HOST ?? '0.0.0.0',
    databaseUrl: required('DATABASE_URL'),
    databaseAppRole: env.DATABASE_APP_ROLE || undefined,
    serviceDatabaseUrl: required('DATABASE_SERVICE_URL'),
    databaseServiceRole: env.DATABASE_SERVICE_ROLE || undefined,
    adminToken: env.ADMIN_TOKEN || undefined,
    tokenEnvironment: production ? 'live' : 'test',
    bodyLimitBytes: Number(env.BODY_LIMIT_BYTES ?? 40 * 1024 * 1024),
    contentDir: env.CONTENT_DIR || 'data/content',
    warmup: loadWarmupSettings(env),
    blockedLinkDomains: (env.BLOCKED_LINK_DOMAINS ?? '').split(',').map((d) => d.trim().toLowerCase().replace(/\.$/, '')).filter(Boolean),
  };
  if (config.adminToken && config.adminToken.length < 32) throw new Error('ADMIN_TOKEN must be at least 32 characters');
  if (!Number.isInteger(config.port) || config.port < 0 || config.port > 65535) throw new Error('PORT must be a port number');
  for (const role of [config.databaseAppRole, config.databaseServiceRole]) {
    if (role && !/^[a-z_][a-z0-9_]*$/.test(role)) throw new Error(`Database role "${role}" is not a plain role name`);
  }
  return config;
}
