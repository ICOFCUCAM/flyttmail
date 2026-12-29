import nodemailer from 'nodemailer';
import { mailBrand, type MailBrand } from '@flyttmail/shared-security';

// Builds the RFC 5322 message once per attempt, signed, from the content document the API stored
// (apps/api send path) — ported from prototype/src/worker.ts buildMail.

/** nodemailer's default DKIM header list, plus Feedback-ID (Gmail only trusts it when signed). */
export const DKIM_SIGNED_HEADERS =
  'From:Sender:Reply-To:Subject:Date:Message-ID:To:Cc:MIME-Version:Content-Type:Content-Transfer-Encoding:Content-ID:' +
  'Content-Description:Resent-Date:Resent-From:Resent-Sender:Resent-To:Resent-Cc:Resent-Message-ID:In-Reply-To:References:' +
  'List-Id:List-Help:List-Unsubscribe:List-Unsubscribe-Post:List-Subscribe:List-Post:List-Owner:List-Archive:OTP-Token:Feedback-ID';

export interface Address {
  name?: string;
  address: string;
}

/** The content document written by the API (version 1). */
export interface ContentDoc {
  version: 1;
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  reply_to: Address[];
  subject: string;
  html: string | null;
  text: string | null;
  headers: Record<string, string>;
  attachments: { filename: string; content_type: string; content_id: string | null; ref: string }[];
}

export interface DkimKey {
  domainName: string;
  keySelector: string;
  privateKey: string;
}

export interface BuildInput {
  messageId: string;
  organizationId: string;
  domain: string;
  doc: ContentDoc;
  attachments: Buffer[];
  /** The customer's key first (DMARC aligns with it), then FlyttMail's own for feedback loops, if configured. */
  dkim: DkimKey[];
  campaignId: string | null;
  /** The platform's header names (HEADER_PREFIX; white label). Default: FlyttMail's. */
  brand?: MailBrand;
}

const asNodemailer = (a: Address) => (a.name ? { name: a.name, address: a.address } : a.address);

export async function buildMessage(input: BuildInput): Promise<Buffer> {
  const { doc } = input;
  const brand = input.brand ?? mailBrand();
  const composer = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  const info = await composer.sendMail({
    from: asNodemailer(doc.from),
    to: doc.to.map(asNodemailer),
    cc: doc.cc.map(asNodemailer),
    // Bcc recipients travel only in the SMTP envelope; never as a header.
    replyTo: doc.reply_to.map(asNodemailer),
    subject: doc.subject,
    html: doc.html ?? undefined,
    text: doc.text ?? undefined,
    headers: {
      ...doc.headers,
      [brand.idHeader]: input.messageId,
      // Gmail Postmaster Tools groups complaint rates by this (campaign:customer:sender); it must be DKIM-signed.
      'Feedback-ID': `${input.campaignId ?? 'tx'}:${input.organizationId}:${brand.feedbackSender}`,
    },
    messageId: `<${input.messageId}@${input.domain}>`,
    attachments: doc.attachments.map((a, i) => ({ filename: a.filename, content: input.attachments[i], contentType: a.content_type, ...(a.content_id ? { cid: a.content_id } : {}) })),
    dkim: input.dkim.length > 0 ? { keys: input.dkim, headerFieldNames: DKIM_SIGNED_HEADERS } : undefined,
  });
  return info.message as Buffer;
}

/** VERP return path on the customer's bounce subdomain: asynchronous bounces name the message. */
export const returnPath = (messageId: string, subdomain: string, domain: string) => `bounce+${messageId}@${subdomain}.${domain}`;
