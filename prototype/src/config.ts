// Runtime configuration, read from environment variables.
import { loadPlatformDkim, type PlatformDkim } from './services/platform-dkim.ts';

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

/**
 * IP warm-up: one daily limit, in recipients, shared by the providers that send from FlyttMail's
 * own IPs (services/warmup.ts). Off when `providers` is empty.
 */
export interface WarmupSettings {
  providers: ProviderName[];
  /** Daily limits for the first growth steps; after the last, the limit grows by `growth` per clean day. */
  schedule: number[];
  growth: number;
  /** The limit never goes above this (also the steady-state daily volume once warm). */
  targetDaily: number;
  /** Share of a day's limit that broadcasts may use; the rest is kept for transactional mail. */
  broadcastShare: number;
  /** Hold the limit when the previous day's hard-bounce or complaint rate is above these. */
  maxBounceRate: number;
  maxComplaintRate: number;
  /** Halve the limit when a rate is this many times its maximum. */
  severeFactor: number;
  /** Rates are only judged with at least this many recipients sent that day. */
  minSample: number;
  /** Grow only when the previous day used at least this share of its limit. */
  minUsedShare: number;
  /** Mailbox providers with their own daily limit and health, besides the total (services/mailbox-providers.ts). */
  groups: ('gmail' | 'microsoft' | 'yahoo')[];
  /** Each group's schedule and target are this share of the total's. */
  groupShare: number;
  /**
   * Sending IPs of the own MTA, each warmed up on its own (WARMUP_IP_POOLS). Every pool has the
   * limits above to itself; the MTA sends each email from the IP its X-Flyttmail-Pool header names
   * (infrastructure/mta, IP_POOLS). Empty: one pool, 'own', for the MTA's single IP.
   */
  ipPools: string[];
}

/** Names of IP pools: also Postfix transport names (fm-<name>) on the MTA. */
export const IP_POOL_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** Most recipients one email may have (services/emails.ts). The first warm-up day must fit one email. */
export const MAX_RECIPIENTS_PER_EMAIL = 50;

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
  warmup: WarmupSettings;
  /** FlyttMail's own DKIM key, signed after the customer's on every message (services/platform-dkim.ts). */
  platformDkim?: PlatformDkim;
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
    warmup: {
      providers: (env.WARMUP_PROVIDERS ?? '').split(',').map((p) => p.trim()).filter((p) => p && p !== 'none') as ProviderName[],
      schedule: (env.WARMUP_SCHEDULE ?? '200,200,500,500,1000,1000,1000').split(',').map((n) => Number(n.trim())),
      growth: Number(env.WARMUP_GROWTH ?? 1.5),
      targetDaily: Number(env.WARMUP_TARGET_DAILY ?? 50_000),
      broadcastShare: Number(env.WARMUP_BROADCAST_SHARE ?? 0.5),
      maxBounceRate: Number(env.WARMUP_MAX_BOUNCE_RATE ?? 0.02),
      maxComplaintRate: Number(env.WARMUP_MAX_COMPLAINT_RATE ?? 0.001),
      severeFactor: 2.5,
      minSample: 50,
      minUsedShare: 0.5,
      groups: (env.WARMUP_GROUPS ?? 'gmail,microsoft,yahoo').split(',').map((g) => g.trim()).filter((g) => g && g !== 'none') as WarmupSettings['groups'],
      groupShare: Number(env.WARMUP_GROUP_SHARE ?? 0.5),
      ipPools: (env.WARMUP_IP_POOLS ?? '').split(',').map((p) => p.trim()).filter(Boolean),
    },
    platformDkim: loadPlatformDkim(env),
    ...overrides,
  };
  if (config.providers.length === 0) throw new Error('DELIVERY_PROVIDERS must name at least one provider');
  for (const p of config.providers) {
    if (!PROVIDERS.includes(p)) throw new Error(`Unknown delivery provider "${p}" (use ${PROVIDERS.join(', ')})`);
  }
  if (config.providers.includes('ses') && (!config.ses.user || !config.ses.pass)) {
    throw new Error('The ses provider needs SES_SMTP_USER and SES_SMTP_PASS');
  }
  validateWarmup(config, env);
  if (env.NODE_ENV === 'production' && config.signingSecret.startsWith('dev-insecure')) {
    throw new Error('SIGNING_SECRET must be set in production');
  }
  return config;
}

function validateWarmup(config: Config, env: NodeJS.ProcessEnv): void {
  const w = config.warmup;
  for (const p of w.providers) {
    if (!PROVIDERS.includes(p)) throw new Error(`WARMUP_PROVIDERS: unknown provider "${p}"`);
  }
  const ints = (xs: number[]) => xs.every((n) => Number.isInteger(n) && n > 0);
  if (w.schedule.length === 0 || !ints(w.schedule)) throw new Error('WARMUP_SCHEDULE must be positive whole numbers, e.g. 200,500,1000');
  if (w.schedule.some((n, i) => i > 0 && n < w.schedule[i - 1])) throw new Error('WARMUP_SCHEDULE must not decrease');
  if (w.schedule[0] < MAX_RECIPIENTS_PER_EMAIL) throw new Error(`WARMUP_SCHEDULE must start at ${MAX_RECIPIENTS_PER_EMAIL} or more (one email can have that many recipients)`);
  if (!(w.growth > 1 && w.growth <= 3)) throw new Error('WARMUP_GROWTH must be above 1 and at most 3');
  if (!ints([w.targetDaily]) || w.targetDaily < w.schedule[w.schedule.length - 1]) throw new Error('WARMUP_TARGET_DAILY must be at least the last WARMUP_SCHEDULE step');
  if (!(w.broadcastShare >= 0 && w.broadcastShare <= 1)) throw new Error('WARMUP_BROADCAST_SHARE must be between 0 and 1');
  for (const g of w.groups) {
    if (!['gmail', 'microsoft', 'yahoo'].includes(g)) throw new Error(`WARMUP_GROUPS: unknown mailbox provider "${g}" (use gmail, microsoft, yahoo or none)`);
  }
  if (!(w.groupShare > 0 && w.groupShare <= 1)) throw new Error('WARMUP_GROUP_SHARE must be above 0 and at most 1');
  for (const p of w.ipPools) {
    if (!IP_POOL_NAME.test(p)) throw new Error(`WARMUP_IP_POOLS: "${p}" is not a valid pool name (lower-case letters, digits and "-", starting with a letter)`);
  }
  if (new Set(w.ipPools).size !== w.ipPools.length) throw new Error('WARMUP_IP_POOLS: a pool is named twice');
  // Only the relay to FlyttMail's own MTA can choose the sending IP (it adds X-Flyttmail-Pool).
  if (w.ipPools.length > 0 && (w.providers.length === 0 || w.providers.some((p) => p !== 'smtp'))) {
    throw new Error('WARMUP_IP_POOLS needs WARMUP_PROVIDERS=smtp (the relay to FlyttMail\'s own MTA)');
  }
  if (w.groups.length > 0 && Math.ceil(w.schedule[0] * w.groupShare) < MAX_RECIPIENTS_PER_EMAIL) {
    throw new Error(`WARMUP_SCHEDULE × WARMUP_GROUP_SHARE must start at ${MAX_RECIPIENTS_PER_EMAIL} or more (one email can have that many recipients)`);
  }
  if (!(w.maxBounceRate > 0 && w.maxBounceRate < 1) || !(w.maxComplaintRate > 0 && w.maxComplaintRate < 1)) {
    throw new Error('WARMUP_MAX_BOUNCE_RATE and WARMUP_MAX_COMPLAINT_RATE must be between 0 and 1');
  }
  // Sending from FlyttMail's own IPs in production without a warm-up limit is refused: a new IP that
  // sends its full volume on day one is blocked for weeks. WARMUP_PROVIDERS=none opts out explicitly.
  const ownIps = config.providers.includes('mx') || (config.providers.includes('smtp') && config.smtpRelay.dsn);
  if (env.NODE_ENV === 'production' && ownIps && env.WARMUP_PROVIDERS === undefined) {
    throw new Error('Set WARMUP_PROVIDERS (e.g. "smtp") when sending from FlyttMail\'s own IPs, or "none" once the IPs are warm');
  }
}
