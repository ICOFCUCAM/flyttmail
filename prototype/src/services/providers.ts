// Delivery infrastructure. Each provider takes a fully built message and an envelope and reports,
// per recipient, whether it was accepted, bounced (permanent 5xx) or deferred (temporary 4xx).
// A provider that cannot be reached at all throws ProviderUnavailableError, and the next provider
// in the failover chain is tried.
import nodemailer from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport';
import type Mail from 'nodemailer/lib/mailer';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config, ProviderName, SmtpSettings } from '../config.ts';
import type { DnsResolver } from './domains.ts';
import { domainOf } from '../lib/util.ts';

export interface RecipientResult {
  recipient: string;
  outcome: 'accepted' | 'bounced' | 'deferred';
  response?: string;
}

export interface DeliveryResult {
  provider: ProviderName;
  /** True when acceptance means "reached the recipient's mail server" (not just a relay). */
  final: boolean;
  messageId: string;
  results: RecipientResult[];
}

export class ProviderUnavailableError extends Error {}

export interface OutgoingMessage {
  /** Nodemailer message options; envelope is set by the provider. */
  mail: Mail.Options;
  envelope: { from: string; to: string[] };
  /** Own MTA only: the IP pool to send from (X-Flyttmail-Pool; the MTA removes it). */
  ipPool?: string;
}

export interface Provider {
  name: ProviderName;
  deliver(msg: OutgoingMessage): Promise<DeliveryResult>;
}

interface SmtpError extends Error {
  responseCode?: number;
  response?: string;
  code?: string;
  command?: string;
  rejected?: string[];
  rejectedErrors?: SmtpError[];
}

function classify(err: SmtpError): 'bounced' | 'deferred' {
  return err.responseCode && err.responseCode >= 500 ? 'bounced' : 'deferred';
}

/** Send through one SMTP server and map the response to per-recipient results. */
async function sendVia(transportOpts: SMTPTransport.Options, msg: OutgoingMessage, recipients: string[]) {
  const transport = nodemailer.createTransport(transportOpts);
  try {
    const info = await transport.sendMail({ ...msg.mail, envelope: { from: msg.envelope.from, to: recipients } });
    const results: RecipientResult[] = [];
    const rejectedErrors = ((info as unknown as SmtpError).rejectedErrors ?? []) as SmtpError[];
    for (const r of info.accepted as string[]) results.push({ recipient: String(r).toLowerCase(), outcome: 'accepted', response: info.response });
    for (const r of info.rejected as string[]) {
      const e = rejectedErrors.find((x) => x.message.includes(String(r)));
      results.push({ recipient: String(r).toLowerCase(), outcome: e ? classify(e) : 'bounced', response: e?.response ?? 'rejected' });
    }
    return { messageId: info.messageId, results };
  } finally {
    transport.close();
  }
}

function isConnectionError(err: SmtpError): boolean {
  return !err.responseCode || ['ECONNECTION', 'ETIMEDOUT', 'ESOCKET', 'EDNS', 'EAUTH', 'ETLS'].includes(err.code ?? '');
}

/** Rejection during RCPT/DATA with all recipients refused, as opposed to an unreachable server. */
function allRejected(err: SmtpError, recipients: string[]): RecipientResult[] {
  const errs = err.rejectedErrors ?? [];
  return recipients.map((r) => {
    const e = errs.find((x) => x.message.includes(r)) ?? err;
    return { recipient: r, outcome: classify(e), response: e.response ?? e.message };
  });
}

/** Amazon SES and any other SMTP relay (Postmark, Mailgun, your own Postfix fleet, ...). */
export function relayProvider(name: 'ses' | 'smtp', settings: SmtpSettings, heloHostname: string): Provider {
  return {
    name,
    async deliver(msg) {
      const opts: SMTPTransport.Options = {
        host: settings.host,
        port: settings.port,
        secure: settings.secure,
        name: heloHostname,
        auth: settings.user ? { user: settings.user, pass: settings.pass } : undefined,
        requireTLS: settings.requireTls ?? false,
        tls: settings.caFile ? { ca: readFileSync(settings.caFile) } : undefined,
        connectionTimeout: 15_000,
        greetingTimeout: 15_000,
        socketTimeout: 60_000,
      };
      // Own MTA: ask for DSNs so delivered / delayed / bounced come back through /feedback/mta.
      // ENVID carries the email id; the VERP return path carries it too.
      const emailId = (msg.mail.headers as Record<string, string> | undefined)?.['X-Flyttmail-Id'];
      let out: OutgoingMessage = settings.dsn
        ? { ...msg, mail: { ...msg.mail, dsn: { id: emailId, return: 'headers', notify: ['success', 'failure', 'delay'] } } }
        : msg;
      // Not DKIM-signed (DKIM_SIGNED_HEADERS), so the MTA can remove it without breaking a signature.
      if (msg.ipPool) out = { ...out, mail: { ...out.mail, headers: { ...(out.mail.headers as Record<string, string>), 'X-Flyttmail-Pool': msg.ipPool } } };
      try {
        const { messageId, results } = await sendVia(opts, out, msg.envelope.to);
        return { provider: name, final: false, messageId, results };
      } catch (e) {
        const err = e as SmtpError;
        if (isConnectionError(err) || (err.responseCode && err.responseCode < 500 && err.command !== 'RCPT TO')) {
          throw new ProviderUnavailableError(`${name}: ${err.message}`);
        }
        return { provider: name, final: false, messageId: '', results: allRejected(err, msg.envelope.to) };
      }
    },
  };
}

/**
 * Own delivery: look up each recipient domain's MX hosts and hand the message directly to them,
 * with opportunistic STARTTLS. This is the "Own SMTP" box: it needs port 25 egress, a static IP
 * with reverse DNS matching HELO_HOSTNAME, and IP warm-up before it carries real volume.
 */
export function mxProvider(heloHostname: string, resolver: DnsResolver, port = 25): Provider {
  return {
    name: 'mx',
    async deliver(msg) {
      const byDomain = new Map<string, string[]>();
      for (const r of msg.envelope.to) {
        const d = domainOf(r);
        byDomain.set(d, [...(byDomain.get(d) ?? []), r]);
      }
      const results: RecipientResult[] = [];
      let messageId = '';
      for (const [domain, recipients] of byDomain) {
        let hosts: string[];
        try {
          const mx = await resolver.resolveMx(domain);
          hosts = mx.sort((a, b) => a.priority - b.priority).map((m) => m.exchange).filter((h) => h && h !== '.');
          if (mx.length > 0 && hosts.length === 0) {
            // Null MX (RFC 7505): the domain accepts no mail.
            for (const r of recipients) results.push({ recipient: r, outcome: 'bounced', response: 'Domain publishes a null MX' });
            continue;
          }
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (code === 'ENOTFOUND') {
            for (const r of recipients) results.push({ recipient: r, outcome: 'bounced', response: `Domain ${domain} does not exist` });
            continue;
          }
          hosts = code === 'ENODATA' ? [domain] : []; // no MX: fall back to the A record (RFC 5321 5.1)
        }
        if (hosts.length === 0) {
          for (const r of recipients) results.push({ recipient: r, outcome: 'deferred', response: `DNS lookup failed for ${domain}` });
          continue;
        }
        let done = false;
        let lastError = 'no MX host reachable';
        for (const host of hosts) {
          try {
            const sent = await sendVia(
              { host, port, secure: false, name: heloHostname, opportunisticTLS: true, tls: { rejectUnauthorized: false }, connectionTimeout: 30_000, greetingTimeout: 30_000, socketTimeout: 120_000 },
              msg,
              recipients,
            );
            messageId = sent.messageId;
            results.push(...sent.results);
            done = true;
            break;
          } catch (e) {
            const err = e as SmtpError;
            lastError = err.response ?? err.message;
            if (isConnectionError(err)) continue; // try the next MX host
            results.push(...allRejected(err, recipients));
            done = true;
            break;
          }
        }
        if (!done) for (const r of recipients) results.push({ recipient: r, outcome: 'deferred', response: lastError });
      }
      return { provider: 'mx', final: true, messageId, results };
    },
  };
}

/** Development provider: renders the signed message to an .eml file and accepts every recipient. */
export function logProvider(outboxDir: string): Provider {
  return {
    name: 'log',
    async deliver(msg) {
      const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'unix' });
      const info = await transport.sendMail({ ...msg.mail, envelope: msg.envelope });
      mkdirSync(outboxDir, { recursive: true });
      const file = join(outboxDir, `${Date.now()}-${info.messageId.replace(/[^\w.@-]/g, '')}.eml`);
      writeFileSync(file, info.message as Buffer);
      return {
        provider: 'log',
        final: true,
        messageId: info.messageId,
        results: msg.envelope.to.map((r) => ({ recipient: r, outcome: 'accepted' as const, response: `written to ${file}` })),
      };
    },
  };
}

export function buildProviders(config: Config, resolver: DnsResolver): Provider[] {
  return config.providers.map((name) => {
    switch (name) {
      case 'ses':
        return relayProvider('ses', config.ses, config.heloHostname);
      case 'smtp':
        return relayProvider('smtp', config.smtpRelay, config.heloHostname);
      case 'mx':
        return mxProvider(config.heloHostname, resolver);
      case 'log':
        return logProvider(config.outboxDir);
    }
  });
}

/** Try providers in order; fall over to the next one only when a provider is unreachable. */
export async function deliverWithFailover(providers: Provider[], msg: OutgoingMessage): Promise<DeliveryResult> {
  const errors: string[] = [];
  for (const p of providers) {
    try {
      return await p.deliver(msg);
    } catch (e) {
      if (!(e instanceof ProviderUnavailableError)) throw e;
      errors.push(e.message);
    }
  }
  throw new ProviderUnavailableError(`All providers unavailable: ${errors.join('; ')}`);
}
