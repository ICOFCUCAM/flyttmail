import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import nodemailer from 'nodemailer';

// Transports take a built, signed message and an envelope, and say what happened, per recipient and as a whole.
// The whole-attempt outcome carries the duplicate rule (plan §3.5, architecture spec §4, AC-2.02):
//
//   unavailable  the attempt failed before the body was sent (connect, TLS, auth, MAIL FROM, the DATA command):
//                nothing reached the server, so another transport may try, or this one later.
//   uncertain    the body was sent, or was being sent, and no final reply came: the server may have the message.
//                It is never sent again by this or any other transport; it is reconciled.
//   answered     the server answered for every recipient (accepted, bounced or deferred, per recipient).

export type SmtpStage = 'connect' | 'auth' | 'mail_from' | 'rcpt_to' | 'data' | 'body' | 'final_reply';

export interface RecipientOutcome {
  email: string;
  /** accepted: taken by the server · bounced: permanent 5xx for this address · deferred: try again · failed: the
   * message itself was refused permanently (not the address: no suppression). */
  outcome: 'accepted' | 'bounced' | 'deferred' | 'failed';
  response: string;
}

export type AttemptResult =
  | { outcome: 'answered'; stage: SmtpStage; recipients: RecipientOutcome[]; response: string; code: string | null; providerMessageId: string | null }
  | { outcome: 'unavailable'; stage: SmtpStage; response: string; code: string | null }
  | { outcome: 'uncertain'; stage: SmtpStage; response: string; code: string | null };

export interface Envelope {
  from: string;
  to: string[];
  /** The message id, sent as the DSN ENVID so delivery reports can be matched (own MTA). */
  envelopeId: string;
}

export interface Transport {
  readonly name: string;
  send(raw: Buffer, envelope: Envelope): Promise<AttemptResult>;
}

/**
 * Follows nodemailer's SMTP transaction log (commands and replies, never the body) to know how far a session got,
 * so a dropped connection can be placed before or after the body.
 *
 * With PIPELINING (RFC 2920) nodemailer sends MAIL FROM, RCPT TO and DATA together and the replies come afterwards,
 * so the stage is set by each *reply*, matched in order to the command it answers; never by the command alone.
 */
export class StageTracker {
  stage: SmtpStage = 'connect';
  /** The server agreed to take the body (354). */
  bodyStarted = false;
  /** The final reply to the body has arrived. */
  done = false;
  private readonly pending: SmtpStage[] = [];
  private readonly entry = (meta: unknown, ...args: unknown[]) => {
    const tnx = (meta as { tnx?: string } | undefined)?.tnx;
    const line = String(args[0] ?? '');
    if (tnx === 'client') {
      const cmd = line.toUpperCase();
      const last = this.pending.at(-1) ?? this.stage;
      this.pending.push(
        cmd.startsWith('MAIL FROM') ? 'mail_from'
        : cmd.startsWith('RCPT TO') ? 'rcpt_to'
        : cmd === 'DATA' ? 'data'
        : cmd.startsWith('AUTH') || last === 'auth' ? 'auth'
        : cmd === '.' && this.bodyStarted ? 'final_reply'
        : 'connect',
      );
    } else if (tnx === 'server') {
      const answers = this.pending.shift();
      if (this.stage === 'final_reply' && (answers === undefined || answers === 'final_reply')) {
        this.done = true;
        return;
      }
      if (answers === undefined) return;
      this.stage = answers;
      if (answers === 'data' && line.startsWith('354')) {
        this.stage = 'body';
        this.bodyStarted = true;
      }
    } else if (tnx === 'message' && /encoded mime message/.test(line)) {
      // The whole body is written; only the server's reply is missing.
      if (this.stage === 'body') this.stage = 'final_reply';
    }
  };
  /** Where the session stopped: the oldest command still waiting for its reply, else the last one answered. */
  get waitingOn(): SmtpStage {
    return this.stage === 'body' || this.stage === 'final_reply' ? this.stage : (this.pending[0] ?? this.stage);
  }
  readonly logger = { trace: this.entry, debug: this.entry, info: this.entry, warn: () => {}, error: () => {}, fatal: () => {} };
}

/** The stage nodemailer names on an error (its `command`). */
function stageOfCommand(command: string | undefined, fallback: SmtpStage): SmtpStage {
  const c = (command ?? '').toUpperCase();
  if (c.startsWith('MAIL FROM')) return 'mail_from';
  if (c.startsWith('RCPT TO')) return 'rcpt_to';
  if (c === 'DATA') return 'data';
  if (c.startsWith('AUTH')) return 'auth';
  if (c === 'CONN' || c === 'GREETING' || c === 'EHLO' || c === 'HELO' || c === 'STARTTLS') return 'connect';
  return fallback;
}

interface SmtpError extends Error {
  code?: string;
  command?: string;
  responseCode?: number;
  response?: string;
  rejected?: string[];
  /** Set on each of rejectedErrors: the address it refused. */
  recipient?: string;
  rejectedErrors?: SmtpError[];
}

const perRecipient = (code: number | undefined): RecipientOutcome['outcome'] => (code !== undefined && code >= 500 ? 'bounced' : 'deferred');

export interface SmtpRelayOptions {
  name?: string;
  host: string;
  port: number;
  /** Implicit TLS (465). Otherwise STARTTLS, required when requireTls is set. */
  secure: boolean;
  requireTls: boolean;
  user?: string;
  password?: string;
  heloHostname: string;
  /** Ask the relay for DSNs (own MTA): delivered, delayed and failed reports come back by message id. */
  dsn: boolean;
  ca?: Buffer;
  timeouts?: { connection: number; greeting: number; socket: number };
}

/** An SMTP relay: FlyttMail's own Postfix (ADR-006), or any relay a transport row points at later (WP 4.3). */
export function smtpRelay(o: SmtpRelayOptions): Transport {
  const t = o.timeouts ?? { connection: 15_000, greeting: 15_000, socket: 60_000 };
  return {
    name: o.name ?? 'smtp',
    async send(raw, envelope) {
      const tracker = new StageTracker();
      const transport = nodemailer.createTransport({
        host: o.host,
        port: o.port,
        secure: o.secure,
        requireTLS: o.requireTls,
        name: o.heloHostname,
        auth: o.user ? { user: o.user, pass: o.password ?? '' } : undefined,
        tls: o.ca ? { ca: o.ca } : undefined,
        connectionTimeout: t.connection,
        greetingTimeout: t.greeting,
        socketTimeout: t.socket,
        transactionLog: true,
        logger: tracker.logger,
      } as Parameters<typeof nodemailer.createTransport>[0]);
      try {
        const info = await transport.sendMail({
          envelope: { from: envelope.from, to: envelope.to },
          raw,
          ...(o.dsn ? { dsn: { id: envelope.envelopeId, return: 'headers', notify: ['success', 'failure', 'delay'] } } : {}),
        } as Parameters<ReturnType<typeof nodemailer.createTransport>['sendMail']>[0]);
        const errors = ((info as unknown as SmtpError).rejectedErrors ?? []) as SmtpError[];
        const recipients: RecipientOutcome[] = [
          ...(info.accepted as string[]).map((r) => ({ email: String(r).toLowerCase(), outcome: 'accepted' as const, response: info.response })),
          ...(info.rejected as string[]).map((r) => {
            const e = errors.find((x) => x.recipient?.toLowerCase() === String(r).toLowerCase());
            return { email: String(r).toLowerCase(), outcome: perRecipient(e?.responseCode), response: e?.response ?? 'rejected' };
          }),
        ];
        return { outcome: 'answered', stage: 'final_reply', recipients, response: info.response, code: info.response.slice(0, 3), providerMessageId: info.messageId ?? null };
      } catch (e) {
        const err = e as SmtpError;
        const response = err.response ?? err.message;
        const code = err.responseCode ? String(err.responseCode) : (err.code ?? null);
        // Every recipient refused at RCPT TO: answered, per address; no body was sent.
        if (err.code === 'EENVELOPE' && err.command === 'RCPT TO') {
          const errors = err.rejectedErrors ?? [];
          return {
            outcome: 'answered',
            stage: 'rcpt_to',
            recipients: envelope.to.map((r) => {
              const x = errors.find((y) => y.recipient?.toLowerCase() === r.toLowerCase());
              return { email: r, outcome: perRecipient(x?.responseCode ?? err.responseCode), response: x?.response ?? response };
            }),
            response,
            code,
            providerMessageId: null,
          };
        }
        // The server read the whole body and answered it: an explicit reply, so the outcome is known.
        if (err.code === 'EMESSAGE' && err.command === 'DATA' && err.responseCode) {
          const outcome = err.responseCode >= 500 ? 'failed' : 'deferred';
          return { outcome: 'answered', stage: 'final_reply', recipients: envelope.to.map((r) => ({ email: r, outcome, response })), response, code, providerMessageId: null };
        }
        // Refused before the body: the envelope (MAIL FROM, the DATA command) or the login. Nothing was handed over.
        // A 5xx here is the relay refusing *us* (credentials, sender policy), not the recipients: never a bounce.
        if (err.code === 'EENVELOPE' || err.code === 'EAUTH') return { outcome: 'unavailable', stage: stageOfCommand(err.command, tracker.waitingOn), response, code };
        // The connection broke (or timed out). Once the server has agreed to take the body it may have it all.
        if (tracker.bodyStarted && !tracker.done) return { outcome: 'uncertain', stage: tracker.waitingOn, response, code };
        return { outcome: 'unavailable', stage: tracker.waitingOn, response, code };
      } finally {
        transport.close();
      }
    },
  };
}

/** Development transport: writes the signed message to a .eml file and accepts every recipient. Sends nothing. */
export function logTransport(dir: string): Transport {
  return {
    name: 'log',
    async send(raw, envelope) {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      const file = join(dir, `${envelope.envelopeId}.eml`);
      await writeFile(file, raw, { mode: 0o600 });
      const response = `written to ${file}`;
      return { outcome: 'answered', stage: 'final_reply', recipients: envelope.to.map((email) => ({ email, outcome: 'accepted', response })), response, code: null, providerMessageId: null };
    },
  };
}
