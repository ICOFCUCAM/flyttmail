// Unauthenticated endpoints: tracking pixels, click redirects, unsubscribe pages, provider feedback.
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../server.ts';
import { escapeHtml } from '../services/templates.ts';
import { TRANSPARENT_GIF, sign, verify } from '../services/tracking.ts';
import { recordEvent, enqueueWebhooks } from '../services/events.ts';
import { suppress } from '../services/suppressions.ts';
import { verifySnsMessage, isSnsUrl, type SnsMessage } from '../services/sns.ts';
import { applyMtaFeedback } from '../services/dsn.ts';
import { now, safeEqual } from '../lib/util.ts';
import type { ContactRow } from '../services/contacts.ts';

function page(title: string, body: string): string {
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1f2937;line-height:1.5}button{font:inherit;padding:.6rem 1.2rem;border-radius:.4rem;border:0;background:#111827;color:#fff;cursor:pointer}</style>
</head><body>${body}</body></html>`;
}

export function publicRoutes(app: FastifyInstance, { db, config, snsCertFetcher, snsTrustCertUrl }: AppContext) {
  app.get('/health', async () => ({ ok: true, time: now() }));

  // FlyttMail's own MTA (Postfix, infrastructure/mta) pipes every message for bounce+<id>@bounces.*
  // here: POST {PUBLIC_URL}/feedback/mta/{token}?rcpt=<envelope recipient>, body = the raw message
  // (message/rfc822). The token is printed by GET /admin/feedback-url. 4xx tells the MTA to drop the
  // message, 5xx to retry it.
  app.register(async (scope) => {
    scope.addContentTypeParser('message/rfc822', { parseAs: 'string', bodyLimit: 10 * 1024 * 1024 }, (_req, body, done) => done(null, body));
    scope.post('/feedback/mta/:token', async (req, reply) => {
      const { token } = req.params as { token: string };
      if (!safeEqual(token, sign(config.signingSecret, 'mta-feedback'))) return reply.code(404).send();
      const rcpt = (req.query as { rcpt?: string }).rcpt;
      if (!rcpt || typeof req.body !== 'string') return reply.code(400).send({ error: 'rcpt and a message/rfc822 body are required' });
      return applyMtaFeedback(db, rcpt, req.body);
    });
  });

  app.get('/t/o/:id/:sig', async (req, reply) => {
    const { id, sig } = req.params as { id: string; sig: string };
    const s = sig.replace(/\.gif$/, '');
    if (verify(config.signingSecret, `open:${id}`, s)) {
      const email = db.prepare('SELECT account_id FROM emails WHERE id = ?').get(id) as { account_id: string } | undefined;
      if (email) recordEvent(db, email.account_id, id, 'email.opened', null, { user_agent: req.headers['user-agent'] ?? null });
    }
    return reply.header('cache-control', 'no-store').type('image/gif').send(TRANSPARENT_GIF);
  });

  app.get('/t/c/:id/:sig', async (req, reply) => {
    const { id, sig } = req.params as { id: string; sig: string };
    const target = (req.query as { u?: string }).u ?? '';
    if (!/^https?:\/\//i.test(target) || !verify(config.signingSecret, `click:${id}:${target}`, sig)) {
      return reply.code(400).type('text/html').send(page('Invalid link', '<h1>This link is invalid</h1>'));
    }
    const email = db.prepare('SELECT account_id FROM emails WHERE id = ?').get(id) as { account_id: string } | undefined;
    if (email) recordEvent(db, email.account_id, id, 'email.clicked', null, { url: target, user_agent: req.headers['user-agent'] ?? null });
    return reply.redirect(target, 302);
  });

  // GET shows a confirmation button (link scanners must not unsubscribe people);
  // POST is RFC 8058 one-click unsubscribe, used by Gmail/Yahoo's "Unsubscribe" button.
  const findContact = (id: string, sig: string) =>
    verify(config.signingSecret, `unsub:${id}`, sig) ? (db.prepare('SELECT * FROM contacts WHERE id = ?').get(id) as ContactRow | undefined) : undefined;

  app.get('/u/:id/:sig', async (req, reply) => {
    const { id, sig } = req.params as { id: string; sig: string };
    const c = findContact(id, sig);
    if (!c) return reply.code(404).type('text/html').send(page('Not found', '<h1>This unsubscribe link is invalid</h1>'));
    if (c.unsubscribed) return reply.type('text/html').send(page('Unsubscribed', `<h1>You are unsubscribed</h1><p>${escapeHtml(c.email)} will not receive these emails anymore.</p>`));
    return reply.type('text/html').send(
      page('Unsubscribe', `<h1>Unsubscribe</h1><p>Stop sending these emails to <b>${escapeHtml(c.email)}</b>?</p><form method="post"><button type="submit">Unsubscribe</button></form>`),
    );
  });

  app.post('/u/:id/:sig', async (req, reply) => {
    const { id, sig } = req.params as { id: string; sig: string };
    const c = findContact(id, sig);
    if (!c) return reply.code(404).type('text/html').send(page('Not found', '<h1>This unsubscribe link is invalid</h1>'));
    if (!c.unsubscribed) {
      db.prepare('UPDATE contacts SET unsubscribed = 1, updated_at = ? WHERE id = ?').run(now(), c.id);
      suppress(db, c.account_id, c.email, 'unsubscribe');
      enqueueWebhooks(db, c.account_id, 'contact.unsubscribed', {
        type: 'contact.unsubscribed',
        created_at: now(),
        data: { contact_id: c.id, audience_id: c.audience_id, email: c.email },
      });
    }
    return reply.type('text/html').send(page('Unsubscribed', `<h1>You are unsubscribed</h1><p>${escapeHtml(c.email)} will not receive these emails anymore.</p>`));
  });

  // Amazon SES → SNS → here. Subscribe the topic to {PUBLIC_URL}/feedback/ses/{token}, where token
  // is printed by `npm run create-account` / GET /admin/feedback-url.
  app.post('/feedback/ses/:token', async (req, reply) => {
    const { token } = req.params as { token: string };
    if (!safeEqual(token, sign(config.signingSecret, 'ses-feedback'))) return reply.code(404).send();
    const msg = (typeof req.body === 'string' ? JSON.parse(req.body) : req.body) as SnsMessage;
    if (!(await verifySnsMessage(msg, snsCertFetcher, snsTrustCertUrl))) return reply.code(403).send({ error: 'invalid signature' });

    if (msg.Type === 'SubscriptionConfirmation') {
      if (msg.SubscribeURL && isSnsUrl(msg.SubscribeURL)) await fetch(msg.SubscribeURL).catch(() => undefined);
      return { confirmed: true };
    }
    if (msg.Type !== 'Notification') return { ignored: true };

    const n = JSON.parse(msg.Message) as {
      notificationType?: string;
      eventType?: string;
      mail: { commonHeaders?: { messageId?: string }; headers?: { name: string; value: string }[] };
      bounce?: { bounceType: string; bouncedRecipients: { emailAddress: string; diagnosticCode?: string }[] };
      complaint?: { complainedRecipients: { emailAddress: string }[]; complaintFeedbackType?: string };
      delivery?: { recipients: string[]; smtpResponse?: string };
    };
    const headerId = n.mail.headers?.find((h) => h.name.toLowerCase() === 'x-flyttmail-id')?.value;
    const emailId = headerId ?? n.mail.commonHeaders?.messageId?.match(/^<?(em_[\w-]+)@/)?.[1];
    const email = emailId ? (db.prepare('SELECT id, account_id FROM emails WHERE id = ?').get(emailId) as { id: string; account_id: string } | undefined) : undefined;
    if (!email) return { ignored: true };
    const type = n.notificationType ?? n.eventType;
    if (type === 'Bounce' && n.bounce) {
      for (const r of n.bounce.bouncedRecipients) {
        const address = r.emailAddress.toLowerCase();
        if (n.bounce.bounceType === 'Permanent') {
          recordEvent(db, email.account_id, email.id, 'email.bounced', address, { provider: 'ses', type: 'hard', response: r.diagnosticCode });
          suppress(db, email.account_id, address, 'bounce', r.diagnosticCode);
        } else {
          recordEvent(db, email.account_id, email.id, 'email.delivery_delayed', address, { provider: 'ses', type: 'soft', response: r.diagnosticCode });
        }
      }
    } else if (type === 'Complaint' && n.complaint) {
      for (const r of n.complaint.complainedRecipients) {
        const address = r.emailAddress.toLowerCase();
        recordEvent(db, email.account_id, email.id, 'email.complained', address, { provider: 'ses', feedback_type: n.complaint.complaintFeedbackType });
        suppress(db, email.account_id, address, 'complaint');
      }
    } else if (type === 'Delivery' && n.delivery) {
      for (const r of n.delivery.recipients) {
        recordEvent(db, email.account_id, email.id, 'email.delivered', r.toLowerCase(), { provider: 'ses', response: n.delivery.smtpResponse });
      }
      db.prepare("UPDATE emails SET status = 'delivered' WHERE id = ? AND status = 'sent'").run(email.id);
    }
    return { processed: true };
  });
}
