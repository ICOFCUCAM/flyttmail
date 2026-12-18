// Warm-up settings from the environment, checked once at start-up (ported from prototype/src/config.ts). The
// delivery worker and the API's operator routes read the same WARMUP_* variables: set them alike on both.

export const MAILBOX_GROUPS = ['gmail', 'microsoft', 'yahoo', 'other'] as const;
export type MailboxGroup = (typeof MAILBOX_GROUPS)[number];
/** The groups that can have a limit of their own. */
export type LimitedGroup = Exclude<MailboxGroup, 'other'>;

/** Names of IP pools: also the MTA's Postfix transports (fm-<name>), infrastructure/mta IP_POOLS. */
export const IP_POOL_NAME = /^[a-z][a-z0-9-]{0,30}$/;

/** Most recipients one email may have (the send API). The first warm-up day must fit one email. */
export const MAX_RECIPIENTS_PER_EMAIL = 50;

export interface WarmupSettings {
  /** The transports that send from FlyttMail's own IPs and share the limits (WARMUP_TRANSPORTS). Empty: off. */
  transports: string[];
  /** Daily limits for the first growth steps; after the last, the limit grows by `growth` per clean day. */
  schedule: number[];
  growth: number;
  /** The limit never goes above this (also the steady-state daily volume once warm). */
  targetDaily: number;
  /** Share of a day's limit that marketing mail may use; the rest is kept for transactional mail. */
  broadcastShare: number;
  /** Hold the limit when the previous day's hard-bounce or complaint rate is above these. */
  maxBounceRate: number;
  maxComplaintRate: number;
  /** Halve the limit when a rate is this many times its maximum. */
  severeFactor: number;
  /** Rates are judged only with at least this many recipients sent that day. */
  minSample: number;
  /** Grow only when the previous day used at least this share of its limit. */
  minUsedShare: number;
  /** Mailbox providers with their own daily limit and health, besides the total. */
  groups: LimitedGroup[];
  /** Each group's schedule and target are this share of the total's. */
  groupShare: number;
  /**
   * Sending IPs of the own MTA, each warmed up on its own (WARMUP_IP_POOLS). The MTA sends each message from the IP
   * its X-Flyttmail-Pool header names. Empty: one pool, 'own', for the MTA's single IP.
   */
  ipPools: string[];
}

const list = (v: string | undefined, fallback: string) =>
  (v ?? fallback)
    .split(',')
    .map((x) => x.trim())
    .filter((x) => x && x !== 'none');

/**
 * Reads and checks WARMUP_*. `knownTransports` are the transport names the process has, so a misspelt
 * WARMUP_TRANSPORTS fails at start-up rather than silently turning the warm-up off.
 */
export function loadWarmupSettings(env: NodeJS.ProcessEnv, knownTransports?: string[]): WarmupSettings {
  const w: WarmupSettings = {
    transports: list(env.WARMUP_TRANSPORTS, ''),
    schedule: (env.WARMUP_SCHEDULE ?? '200,200,500,500,1000,1000,1000').split(',').map((n) => Number(n.trim())),
    growth: Number(env.WARMUP_GROWTH ?? 1.5),
    targetDaily: Number(env.WARMUP_TARGET_DAILY ?? 50_000),
    broadcastShare: Number(env.WARMUP_BROADCAST_SHARE ?? 0.5),
    maxBounceRate: Number(env.WARMUP_MAX_BOUNCE_RATE ?? 0.02),
    maxComplaintRate: Number(env.WARMUP_MAX_COMPLAINT_RATE ?? 0.001),
    severeFactor: 2.5,
    minSample: 50,
    minUsedShare: 0.5,
    groups: list(env.WARMUP_GROUPS, 'gmail,microsoft,yahoo') as LimitedGroup[],
    groupShare: Number(env.WARMUP_GROUP_SHARE ?? 0.5),
    ipPools: list(env.WARMUP_IP_POOLS, ''),
  };
  validateWarmup(w, knownTransports);
  return w;
}

export function validateWarmup(w: WarmupSettings, knownTransports?: string[]): void {
  if (knownTransports) {
    for (const t of w.transports) if (!knownTransports.includes(t)) throw new Error(`WARMUP_TRANSPORTS: "${t}" is not one of TRANSPORTS (${knownTransports.join(', ')})`);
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
  if (new Set(w.groups).size !== w.groups.length) throw new Error('WARMUP_GROUPS: a provider is named twice');
  if (!(w.groupShare > 0 && w.groupShare <= 1)) throw new Error('WARMUP_GROUP_SHARE must be above 0 and at most 1');
  if (w.groups.length > 0 && Math.ceil(w.schedule[0] * w.groupShare) < MAX_RECIPIENTS_PER_EMAIL) {
    throw new Error(`WARMUP_SCHEDULE × WARMUP_GROUP_SHARE must start at ${MAX_RECIPIENTS_PER_EMAIL} or more (one email can have that many recipients)`);
  }
  for (const p of w.ipPools) {
    if (!IP_POOL_NAME.test(p)) throw new Error(`WARMUP_IP_POOLS: "${p}" is not a valid pool name (lower-case letters, digits and "-", starting with a letter)`);
  }
  if (new Set(w.ipPools).size !== w.ipPools.length) throw new Error('WARMUP_IP_POOLS: a pool is named twice');
  // Only the relay to FlyttMail's own MTA can choose the sending IP (the worker adds X-Flyttmail-Pool for it).
  if (w.ipPools.length > 0 && (w.transports.length !== 1 || w.transports[0] !== 'smtp')) {
    throw new Error("WARMUP_IP_POOLS needs WARMUP_TRANSPORTS=smtp (the relay to FlyttMail's own MTA)");
  }
  if (!(w.maxBounceRate > 0 && w.maxBounceRate < 1) || !(w.maxComplaintRate > 0 && w.maxComplaintRate < 1)) {
    throw new Error('WARMUP_MAX_BOUNCE_RATE and WARMUP_MAX_COMPLAINT_RATE must be between 0 and 1');
  }
}

/** Settings for one group's own limit: the total's schedule and target scaled by groupShare. */
export function groupSettings(w: WarmupSettings): WarmupSettings {
  return { ...w, schedule: w.schedule.map((n) => Math.ceil(n * w.groupShare)), targetDaily: Math.ceil(w.targetDaily * w.groupShare) };
}
