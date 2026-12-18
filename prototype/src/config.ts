// Runtime configuration, read from environment variables.

/** Delivery providers. 'ses' = Amazon SES, 'smtp' = any SMTP relay, 'mx' = own direct-to-MX delivery, 'log' = write .eml files (dev). */
export type ProviderName = 'ses' | 'smtp' | 'mx' | 'log';
const PROVIDERS: ProviderName[] = ['ses', 'smtp', 'mx', 'log'];

export interface SmtpSettings {
  host: string;
  port: number;
  secure: boolean;
  user?: string;
  pass?: string;
  /** Refuse to send unless the server offers STARTTLS (always use this for FlyttMail's own MTA). */
  requireTls?: boolean;
  /** PEM CA file to trust for the server's certificate (only for private CAs; normal certificates need none). */
  caFile?: string;
  /** Ask the server for delivery status notifications (RFC 3461) on success, failure and delay. Only for FlyttMail's own MTA, which pipes them back to /feedback/mta. */
  dsn?: boolean;
}

export type Feature = 'webhooks' | 'scheduling' | 'automations' | 'analytics' | 'broadcasts' | 'dedicated_ip';

export interface PlanDefinition {
  name: string;
  /** Illustrative list price in USD per month; billing is outside this service. */
  priceUsd: number | null;
  monthlyEmails: number;
  dailyEmails: number;
  maxDomains: number;
  requestsPerSecond: number;
  features: Feature[];
}

/** Commercial tiers. Allowances are starting points: set them from real provider and infrastructure costs. */
export const PLANS: Record<string, PlanDefinition> = {
  starter: { name: 'Starter', priceUsd: 0, monthlyEmails: 3_000, dailyEmails: 100, maxDomains: 1, requestsPerSecond: 2, features: [] },
  developer: {
    name: 'Developer',
    priceUsd: 19,
    monthlyEmails: 50_000,
    dailyEmails: 5_000,
    maxDomains: 10,
    requestsPerSecond: 10,
    features: ['webhooks', 'scheduling', 'automations', 'analytics', 'broadcasts'],
  },
  business: {
    name: 'Business',
    priceUsd: 79,
    monthlyEmails: 250_000,
    dailyEmails: 50_000,
    maxDomains: 50,
    requestsPerSecond: 25,
    features: ['webhooks', 'scheduling', 'automations', 'analytics', 'broadcasts'],
  },
  enterprise: {
    name: 'Enterprise',
    priceUsd: null,
    monthlyEmails: 10_000_000,
    dailyEmails: 1_000_000,
    maxDomains: 1_000,
    requestsPerSecond: 100,
    features: ['webhooks', 'scheduling', 'automations', 'analytics', 'broadcasts', 'dedicated_ip'],
  },
};

export const DEFAULT_PLAN = 'starter';

export interface Config {
  port: number;
  host: string;
  databasePath: string;
  /** Public base URL of this service, used for tracking and unsubscribe links. */
  publicUrl: string;
  /** Hostname announced in SMTP HELO/EHLO. Must have matching forward and reverse DNS in production. */
  heloHostname: string;
  /** What a customer's SPF record must include, e.g. "include:_spf.flyttmail.com". */
  spfInclude: string;
  /** Host that customers point their bounce (return-path) subdomain MX record at. */
  bounceMxHost: string;
  /** Ordered failover chain: the first provider is tried first, later ones on transient failure. */
  providers: ProviderName[];
  ses: SmtpSettings;
  smtpRelay: SmtpSettings;
  /** Port for the inbound SMTP relay that customers submit mail to (0 disables it). */
  smtpRelayPort: number;
  outboxDir: string;
  /** Secret used to sign tracking and unsubscribe links. */
  signingSecret: string;
  /** Token for /admin endpoints (account provisioning). Empty disables the admin API. */
  adminToken: string;
  workerIntervalMs: number;
  workerBatchSize: number;
  maxAttempts: number;
  /** OPALAVA (or any SIEM) endpoint that receives security events. Empty disables forwarding. */
  opalavaWebhookUrl: string;
  opalavaSecret: string;
  /** Link hosts that may never appear in outgoing mail. */
  blockedLinkDomains: string[];
  /** Development only: let accounts send from domains that are not DNS-verified. */
  allowUnverifiedDomains: boolean;
}

function bool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, overrides: Partial<Config> = {}): Config {
  const port = Number(env.PORT ?? 3000);
  const config: Config = {
    port,
    host: env.HOST ?? '0.0.0.0',
    databasePath: env.DATABASE_PATH ?? 'data/flyttmail.db',
    publicUrl: (env.PUBLIC_URL ?? `http://localhost:${port}`).replace(/\/$/, ''),
    heloHostname: env.HELO_HOSTNAME ?? 'mta.flyttmail.local',
    spfInclude: env.SPF_INCLUDE ?? 'include:_spf.flyttmail.local',
    bounceMxHost: env.BOUNCE_MX_HOST ?? 'feedback.flyttmail.local',
    providers: (env.DELIVERY_PROVIDERS ?? 'log').split(',').map((p) => p.trim()).filter(Boolean) as ProviderName[],
    ses: {
      host: env.SES_SMTP_HOST ?? `email-smtp.${env.SES_REGION ?? 'eu-north-1'}.amazonaws.com`,
      port: Number(env.SES_SMTP_PORT ?? 587),
      secure: bool(env.SES_SMTP_SECURE, false),
      user: env.SES_SMTP_USER || undefined,
      pass: env.SES_SMTP_PASS || undefined,
    },
    smtpRelayPort: Number(env.SMTP_RELAY_PORT ?? 0),
    smtpRelay: {
      host: env.SMTP_HOST ?? 'localhost',
      port: Number(env.SMTP_PORT ?? 1025),
      secure: bool(env.SMTP_SECURE, false),
      user: env.SMTP_USER || undefined,
      pass: env.SMTP_PASS || undefined,
      requireTls: bool(env.SMTP_REQUIRE_TLS, false),
      caFile: env.SMTP_CA_FILE || undefined,
      dsn: bool(env.SMTP_DSN, false),
    },
    outboxDir: env.OUTBOX_DIR ?? 'data/outbox',
    signingSecret: env.SIGNING_SECRET ?? 'dev-insecure-signing-secret-change-me',
    adminToken: env.ADMIN_TOKEN ?? '',
    workerIntervalMs: Number(env.WORKER_INTERVAL_MS ?? 1000),
    workerBatchSize: Number(env.WORKER_BATCH_SIZE ?? 25),
    maxAttempts: Number(env.MAX_ATTEMPTS ?? 8),
    opalavaWebhookUrl: env.OPALAVA_WEBHOOK_URL ?? '',
    opalavaSecret: env.OPALAVA_SECRET ?? '',
    blockedLinkDomains: (env.BLOCKED_LINK_DOMAINS ?? '').split(',').map((d) => d.trim().toLowerCase()).filter(Boolean),
    allowUnverifiedDomains: bool(env.ALLOW_UNVERIFIED_DOMAINS, false),
    ...overrides,
  };
  if (config.providers.length === 0) throw new Error('DELIVERY_PROVIDERS must name at least one provider');
  for (const p of config.providers) {
    if (!PROVIDERS.includes(p)) throw new Error(`Unknown delivery provider "${p}" (use ${PROVIDERS.join(', ')})`);
  }
  if (config.providers.includes('ses') && (!config.ses.user || !config.ses.pass)) {
    throw new Error('The ses provider needs SES_SMTP_USER and SES_SMTP_PASS');
  }
  if (env.NODE_ENV === 'production' && config.signingSecret.startsWith('dev-insecure')) {
    throw new Error('SIGNING_SECRET must be set in production');
  }
  return config;
}
