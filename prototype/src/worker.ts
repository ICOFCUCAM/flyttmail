// Queue engine. Durable queues live in the database (emails, webhook_deliveries, broadcasts,
// automation_runs); workers claim due rows atomically, so several worker processes can run.
import type Mail from 'nodemailer/lib/mailer';
import type { DB } from './db.ts';
import type { Config, ProviderName } from './config.ts';
import { transaction } from './db.ts';
import { hmac, now, parseJson, type Address } from './lib/util.ts';
import type { DomainRow } from './services/domains.ts';
import { deliverWithFailover, ProviderUnavailableError, type Provider, type RecipientResult } from './services/providers.ts';
import { recordEvent } from './services/events.ts';
import { suppress, suppressedSet } from './services/suppressions.ts';
import { instrumentHtml } from './services/tracking.ts';
import type { Attachment, EmailRow } from './services/emails.ts';
import { insertEmail, prepareEmail, reserveQuota } from './services/emails.ts';
import { fanOutBroadcast, type BroadcastRow } from './services/broadcasts.ts';
import { advanceRun, type RunRow } from './services/automations.ts';
import { evaluateAccounts, forwardSecurityEvents } from './services/security.ts';
import { reserve, settle, nextDayStart, type Reservation, type GroupCounts } from './services/warmup.ts';
import { classifyDomains } from './services/mailbox-providers.ts';
import type { DnsResolver } from './services/domains.ts';
import { domainOf } from './lib/util.ts';

/** nodemailer's default DKIM header list, plus Feedback-ID (Gmail only trusts it when signed). */
const DKIM_SIGNED_HEADERS =
  'From:Sender:Reply-To:Subject:Date:Message-ID:To:Cc:MIME-Version:Content-Type:Content-Transfer-Encoding:Content-ID:' +
  'Content-Description:Resent-Date:Resent-From:Resent-Sender:Resent-To:Resent-Cc:Resent-Message-ID:In-Reply-To:References:' +
  'List-Id:List-Help:List-Unsubscribe:List-Unsubscribe-Post:List-Subscribe:List-Post:List-Owner:List-Archive:OTP-Token:Feedback-ID';

/** Retry schedule for deferred mail: 1m, 5m, 15m, 1h, 3h, 6h, 12h, 24h. */
const BACKOFF_SECONDS = [60, 300, 900, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];

export function backoff(attempt: number): string {
  const s = BACKOFF_SECONDS[Math.min(attempt - 1, BACKOFF_SECONDS.length - 1)];
  return new Date(Date.now() + s * 1000).toISOString();
}

export interface WorkerDeps {
  db: DB;
  config: Config;
  providers: Provider[];
  fetchImpl?: typeof fetch;
  /** MX lookups that tell Google Workspace / Microsoft 365 domains apart for the warm-up limits. */
  resolver?: DnsResolver;
}

function claimEmails(db: DB, limit: number): EmailRow[] {
  const ts = now();
  const due = db
    // Mail of suspended accounts is held (not dropped) until an administrator reinstates or rejects it.
    .prepare(
      `SELECT e.id, e.status FROM emails e JOIN accounts a ON a.id = e.account_id
       WHERE e.status IN ('queued','scheduled','deferred') AND e.next_attempt_at <= ? AND a.status = 'active'
       ORDER BY e.next_attempt_at LIMIT ?`,
    )
    .all(ts, limit) as { id: string; status: string }[];
  const claimed: EmailRow[] = [];
  for (const d of due) {
    const res = db.prepare("UPDATE emails SET status = 'sending' WHERE id = ? AND status = ?").run(d.id, d.status);
    if (res.changes === 1) claimed.push(db.prepare('SELECT * FROM emails WHERE id = ?').get(d.id) as unknown as EmailRow);
  }
  return claimed;
}

function buildMail(config: Config, email: EmailRow, domain: DomainRow | undefined): Mail.Options {
  const addr = (json: string) => parseJson<Address[]>(json, []).map((a) => (a.name ? { name: a.name, address: a.address } : a.address));
  let html = email.html ?? undefined;
  if (html && domain && (domain.open_tracking || domain.click_tracking)) {
    html = instrumentHtml(html, {
      publicUrl: config.publicUrl,
      secret: config.signingSecret,
      emailId: email.id,
      opens: Boolean(domain.open_tracking),
      clicks: Boolean(domain.click_tracking),
    });
  }
  const fromDomain = email.from_addr.slice(email.from_addr.lastIndexOf('@') + 1).replace(/>$/, '');
  // The customer's signature first (DMARC aligns with it), then FlyttMail's own (feedback loops).
  const dkimKeys = [
    ...(domain ? [{ domainName: domain.name, keySelector: domain.dkim_selector, privateKey: domain.dkim_private_key }] : []),
    ...(config.platformDkim && config.platformDkim.domain !== domain?.name
      ? [{ domainName: config.platformDkim.domain, keySelector: config.platformDkim.selector, privateKey: config.platformDkim.privateKey }]
      : []),
  ];
  return {
    from: email.from_addr,
    to: addr(email.to_json),
    cc: addr(email.cc_json),
    // Bcc recipients travel only in the SMTP envelope; never as a header.
    replyTo: addr(email.reply_to_json),
    subject: email.subject,
    html,
    text: email.text ?? undefined,
    headers: {
      ...parseJson<Record<string, string>>(email.headers_json, {}),
      'X-Flyttmail-Id': email.id,
      // Gmail Postmaster Tools groups complaint rates by this (campaign:customer:sender); it must be DKIM-signed.
      'Feedback-ID': `${email.broadcast_id ?? 'tx'}:${email.account_id}:flyttmail`,
    },
    messageId: `<${email.id}@${fromDomain}>`,
    attachments: parseJson<Attachment[]>(email.attachments_json, []).map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.content, 'base64'),
      contentType: a.content_type,
    })),
    dkim: dkimKeys.length > 0 ? { keys: dkimKeys, headerFieldNames: DKIM_SIGNED_HEADERS } : undefined,
  };
}

export async function processEmail(deps: WorkerDeps, email: EmailRow): Promise<void> {
  const { db, config, providers } = deps;
  const domain = email.domain_id ? (db.prepare('SELECT * FROM domains WHERE id = ?').get(email.domain_id) as DomainRow | undefined) : undefined;
  const all = ['to_json', 'cc_json', 'bcc_json'].flatMap((k) => parseJson<Address[]>(email[k as 'to_json'], []).map((a) => a.address));
  let recipients = parseJson<string[] | null>(email.pending_recipients_json, null) ?? all;

  if (email.attempts === 0) {
    const suppressed = suppressedSet(db, email.account_id, recipients);
    for (const r of suppressed) recordEvent(db, email.account_id, email.id, 'email.suppressed', r, { reason: 'Recipient is on the suppression list' });
    recipients = recipients.filter((r) => !suppressed.has(r));
    if (recipients.length === 0) {
      db.prepare("UPDATE emails SET status = 'suppressed', attempts = 1, pending_recipients_json = '[]' WHERE id = ?").run(email.id);
      return;
    }
  }

  // Return-Path on the customer's bounce subdomain, with the email id in it (VERP) so asynchronous
  // bounces can be matched back to the message.
  const envelopeFrom = domain ? `bounce+${email.id}@bounces.${domain.name}` : email.from_addr.replace(/^.*<|>$/g, '');
  const attempt = email.attempts + 1;
  let results: RecipientResult[];
  let provider: string | null = email.provider;
  let final = true;
  let messageId = email.message_id;

  // IP warm-up: providers that send from FlyttMail's own IPs share a daily limit. Mail that does
  // not fit skips them (to a fallback relay, if the chain has one) or waits for the next UTC day.
  const capped = new Set(config.warmup.providers);
  let chain = providers;
  let reservation: Reservation | undefined;
  let sentVia: ProviderName | null = null;
  let groupOf = new Map<string, string>();
  if (capped.size > 0 && providers.some((p) => capped.has(p.name))) {
    groupOf = await classifyDomains(db, recipients.map(domainOf), deps.resolver);
    reservation = reserve(db, config.warmup, countByGroup(recipients, groupOf), Boolean(email.broadcast_id), new Date(), email.account_id);
    if (!reservation) chain = providers.filter((p) => !capped.has(p.name));
    if (chain.length === 0) {
      holdForWarmup(db, email, recipients);
      return;
    }
  }

  try {
    const ipPool = reservation && config.warmup.ipPools.length > 0 ? reservation.pool : undefined;
    const res = await deliverWithFailover(chain, { mail: buildMail(config, email, domain), envelope: { from: envelopeFrom, to: recipients }, ipPool });
    results = res.results;
    provider = res.provider;
    sentVia = res.provider;
    final = res.final;
    messageId = res.messageId || messageId;
  } catch (err) {
    const message = err instanceof ProviderUnavailableError ? err.message : `Unexpected error: ${(err as Error).message}`;
    results = recipients.map((r) => ({ recipient: r, outcome: 'deferred' as const, response: message }));
  }
  // The IP pool this attempt sent from, so later bounces and complaints count against that IP.
  let ipPool: string | null = null;
  if (reservation) {
    // Count only what this attempt's own-IP provider accepted; release the rest of the reservation.
    const accepted = results.filter((r) => r.outcome === 'accepted').map((r) => r.recipient);
    const own = sentVia !== null && capped.has(sentVia);
    settle(db, reservation, countByGroup(own ? accepted : [], groupOf));
    if (own && accepted.length > 0) ipPool = reservation.pool;
  }

  transaction(db, () => {
    const deferred: string[] = [];
    let lastError: string | null = null;
    for (const r of results) {
      if (r.outcome === 'accepted') {
        recordEvent(db, email.account_id, email.id, final ? 'email.delivered' : 'email.sent', r.recipient, { provider, response: r.response });
      } else if (r.outcome === 'bounced') {
        lastError = r.response ?? 'bounced';
        recordEvent(db, email.account_id, email.id, 'email.bounced', r.recipient, { provider, type: 'hard', response: r.response });
        suppress(db, email.account_id, r.recipient, 'bounce', r.response);
      } else {
        lastError = r.response ?? 'deferred';
        deferred.push(r.recipient);
      }
    }
    // Recipients that a provider neither accepted nor rejected are retried as well.
    const answered = new Set(results.map((r) => r.recipient));
    for (const r of recipients) if (!answered.has(r)) deferred.push(r);

    const accepted = db
      .prepare("SELECT COUNT(*) AS n FROM email_events WHERE email_id = ? AND type IN ('email.sent','email.delivered')")
      .get(email.id) as { n: number };
    let status: string;
    let next = email.next_attempt_at;
    if (deferred.length > 0 && attempt < config.maxAttempts) {
      status = 'deferred';
      next = backoff(attempt);
      for (const r of deferred) recordEvent(db, email.account_id, email.id, 'email.delivery_delayed', r, { attempt, response: lastError, next_attempt_at: next });
    } else {
      for (const r of deferred) {
        recordEvent(db, email.account_id, email.id, 'email.failed', r, { attempts: attempt, response: lastError });
      }
      status = accepted.n > 0 ? (final ? 'delivered' : 'sent') : deferred.length > 0 ? 'failed' : 'bounced';
    }
    db.prepare(
      `UPDATE emails SET status = ?, attempts = ?, next_attempt_at = ?, pending_recipients_json = ?, last_error = ?, provider = ?, message_id = ?,
         ip_pool = COALESCE(?, ip_pool), sent_at = CASE WHEN ? > 0 THEN COALESCE(sent_at, ?) ELSE sent_at END WHERE id = ?`,
    ).run(status, attempt, next, JSON.stringify(status === 'deferred' ? deferred : []), lastError, provider, messageId, ipPool, accepted.n, now(), email.id);
  });
}

function countByGroup(recipients: string[], groupOf: Map<string, string>): GroupCounts {
  const out: GroupCounts = {};
  for (const r of recipients) {
    const g = (groupOf.get(domainOf(r)) ?? 'other') as keyof GroupCounts;
    out[g] = (out[g] ?? 0) + 1;
  }
  return out;
}

/** Today's warm-up limit is used up: wait for the next UTC day. Not a delivery attempt. */
function holdForWarmup(db: DB, email: EmailRow, recipients: string[]): void {
  const next = nextDayStart();
  transaction(db, () => {
    for (const r of recipients) {
      recordEvent(db, email.account_id, email.id, 'email.delivery_delayed', r, { reason: 'warmup_daily_limit', next_attempt_at: next });
    }
    db.prepare('UPDATE emails SET status = ?, next_attempt_at = ?, pending_recipients_json = ? WHERE id = ?')
      .run(email.attempts === 0 ? 'queued' : 'deferred', next, JSON.stringify(recipients), email.id);
  });
}

export async function processEmails(deps: WorkerDeps): Promise<number> {
  const batch = claimEmails(deps.db, deps.config.workerBatchSize);
  await Promise.all(batch.map((e) => processEmail(deps, e)));
  return batch.length;
}

const WEBHOOK_MAX_ATTEMPTS = 8;

export function webhookSignature(secret: string, timestamp: number, body: string): string {
  return `t=${timestamp},v1=${hmac(secret, `${timestamp}.${body}`)}`;
}

export async function processWebhooks(deps: WorkerDeps): Promise<number> {
  const { db } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const due = db
    .prepare(
      `SELECT d.*, w.url, w.secret FROM webhook_deliveries d JOIN webhooks w ON w.id = d.webhook_id
       WHERE d.status = 'pending' AND d.next_attempt_at <= ? ORDER BY d.next_attempt_at LIMIT 50`,
    )
    .all(now()) as { id: string; payload: string; attempts: number; url: string; secret: string; event_type: string }[];
  await Promise.all(
    due.map(async (d) => {
      const claimed = db.prepare("UPDATE webhook_deliveries SET status = 'sending' WHERE id = ? AND status = 'pending'").run(d.id);
      if (claimed.changes !== 1) return;
      const attempt = d.attempts + 1;
      const ts = Math.floor(Date.now() / 1000);
      let statusCode: number | null = null;
      let error: string | null = null;
      try {
        const res = await fetchImpl(d.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'user-agent': 'Flyttmail-Webhooks/1.0',
            'flyttmail-event': d.event_type,
            'flyttmail-delivery': d.id,
            'flyttmail-signature': webhookSignature(d.secret, ts, d.payload),
          },
          body: d.payload,
          signal: AbortSignal.timeout(10_000),
          redirect: 'manual',
        });
        statusCode = res.status;
        if (!res.ok) error = `HTTP ${res.status}`;
      } catch (err) {
        error = (err as Error).message;
      }
      if (!error) {
        db.prepare("UPDATE webhook_deliveries SET status = 'delivered', attempts = ?, response_status = ?, delivered_at = ? WHERE id = ?").run(attempt, statusCode, now(), d.id);
      } else if (attempt >= WEBHOOK_MAX_ATTEMPTS) {
        db.prepare("UPDATE webhook_deliveries SET status = 'failed', attempts = ?, response_status = ?, last_error = ? WHERE id = ?").run(attempt, statusCode, error, d.id);
      } else {
        db.prepare("UPDATE webhook_deliveries SET status = 'pending', attempts = ?, response_status = ?, last_error = ?, next_attempt_at = ? WHERE id = ?")
          .run(attempt, statusCode, error, backoff(attempt), d.id);
      }
    }),
  );
  return due.length;
}

export function processBroadcasts(deps: WorkerDeps): number {
  const { db, config } = deps;
  const due = db
    .prepare("SELECT b.*, a.plan FROM broadcasts b JOIN accounts a ON a.id = b.account_id WHERE b.status = 'queued' AND a.status = 'active' AND COALESCE(b.scheduled_at, '') <= ?")
    .all(now()) as unknown as (BroadcastRow & { plan: string })[];
  for (const b of due) {
    const claimed = db.prepare("UPDATE broadcasts SET status = 'sending' WHERE id = ? AND status = 'queued'").run(b.id);
    if (claimed.changes === 1) fanOutBroadcast(db, config, b, b.plan);
  }
  return due.length;
}

export function processAutomations(deps: WorkerDeps): number {
  const { db, config } = deps;
  const due = db
    .prepare("SELECT r.*, a.plan FROM automation_runs r JOIN accounts a ON a.id = r.account_id WHERE r.status = 'active' AND a.status = 'active' AND r.next_run_at <= ? LIMIT 100")
    .all(now()) as unknown as (RunRow & { plan: string })[];
  for (const run of due) {
    try {
      transaction(db, () =>
        advanceRun(db, run, (step, email, vars) => {
          reserveQuota(db, run.account_id, run.plan, 1);
          const prepared = prepareEmail(db, config, run.account_id, {
            from: step.from,
            to: email,
            reply_to: step.reply_to,
            subject: step.subject,
            template: { id: step.template, variables: vars },
            tags: [{ name: 'automation', value: run.automation_id }],
          });
          insertEmail(db, run.account_id, prepared);
        }),
      );
    } catch (err) {
      db.prepare("UPDATE automation_runs SET status = 'failed', last_error = ? WHERE id = ?").run((err as Error).message, run.id);
    }
  }
  return due.length;
}

let lastAbuseCheck = 0;

/** One pass over every queue. Returns how many items were handled. */
export async function tick(deps: WorkerDeps): Promise<number> {
  if (Date.now() - lastAbuseCheck > 60_000) {
    lastAbuseCheck = Date.now();
    evaluateAccounts(deps.db);
  }
  let n = processBroadcasts(deps) + processAutomations(deps);
  n += await processEmails(deps);
  n += await processWebhooks(deps);
  await forwardSecurityEvents(deps.db, deps.config, deps.fetchImpl);
  return n;
}

export function startWorker(deps: WorkerDeps): { stop: () => Promise<void> } {
  // Recover rows left mid-flight by a crashed worker.
  deps.db.prepare("UPDATE emails SET status = 'deferred' WHERE status = 'sending'").run();
  deps.db.prepare("UPDATE webhook_deliveries SET status = 'pending' WHERE status = 'sending'").run();
  deps.db.prepare("UPDATE broadcasts SET status = 'queued' WHERE status = 'sending'").run();
  let running = true;
  let current: Promise<unknown> = Promise.resolve();
  const loop = async () => {
    while (running) {
      current = tick(deps).catch((err) => console.error('[worker]', err));
      const handled = await current;
      if (!running) break;
      if (!handled) await new Promise((r) => setTimeout(r, deps.config.workerIntervalMs));
    }
  };
  void loop();
  return {
    stop: async () => {
      running = false;
      await current;
    },
  };
}
