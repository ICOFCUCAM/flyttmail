// The body of a webhook: the contract's WebhookEventPayload, built from the stored event and its message. Only these
// fields leave FlyttMail: internal details of an event (transport names, IP pools, attempt numbers) stay inside.
import type pg from 'pg';

type Json = Record<string, unknown>;

interface Row {
  id: string;
  type: string;
  occurred_at: Date;
  data: Json;
  recipient: string | null;
  email_id: string;
  from_address: string;
  subject: string;
  stream: string;
  tags: unknown;
  domain_name: string;
  to: string[];
}

const str = (v: unknown) => (typeof v === 'string' && v.length > 0 ? v : undefined);
const prune = (o: Json): Json => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

/** "550 5.1.1 user unknown", "smtp; 550 …" → 550. */
function smtpCode(response: string | undefined): number | undefined {
  const m = response?.match(/(?:^|[\s;])([245]\d\d)(?=[\s-]|$)/);
  return m ? Number(m[1]) : undefined;
}

/** The type-specific object of an event (contract: bounce, complaint, failure, delay, …). */
function details(type: string, d: Json): Json {
  const response = str(d.response);
  switch (type) {
    case 'bounced':
      return {
        bounce: prune({
          type: d.type === 'hard' ? 'permanent' : d.type === 'soft' ? 'transient' : 'undetermined',
          smtp_code: smtpCode(response),
          status: str(d.status),
          diagnostic: response,
        }),
      };
    case 'complained':
      return { complaint: prune({ feedback_type: str(d.feedback_type), user_agent: str(d.user_agent), recipient_unknown: d.recipient_unknown === true ? true : undefined }) };
    case 'failed':
      return { failure: prune({ reason: str(d.reason) ?? response, attempts: typeof d.attempts === 'number' ? d.attempts : undefined }) };
    case 'deferred':
      return { delay: prune({ reason: str(d.reason), response, next_attempt_at: str(d.next_attempt_at) }) };
    case 'delivered':
      return { delivery: prune({ response, remote_mta: str(d.remote_mta) }) };
    case 'suppressed':
      return { suppression: prune({ reason: str(d.reason) }) };
    case 'delivery_uncertain':
      return { uncertain: prune({ smtp_stage: str(d.smtp_stage) }) };
    case 'scheduled':
      return prune({ scheduled_at: str(d.scheduled_at) });
    case 'clicked':
      return { click: prune({ url: str(d.url) }) };
    default:
      return {};
  }
}

/**
 * The payload for one stored event, or undefined if the event no longer exists (its message was deleted). `recipient`
 * is the address the event is about, or "" when it is about the whole message (scheduled, canceled, an uncertain
 * hand-over) or about a recipient nobody can name (a redacted complaint); `to` lists the To addresses (never Bcc).
 */
export async function buildPayload(db: pg.Pool | pg.PoolClient, organizationId: string, eventId: string, eventType: string): Promise<Json | undefined> {
  if (eventType.startsWith('domain.')) return domainPayload(db, organizationId, eventId, eventType);
  const e = (
    await db.query<Row>(
      `SELECT ev.id, ev.type, ev.occurred_at, ev.data, r.email AS recipient, m.id AS email_id, m.from_address, m.subject, m.stream, m.tags,
              d.domain_name,
              (SELECT coalesce(array_agg(x.email ORDER BY x.email), '{}') FROM flyttmail.recipients x
               WHERE x.message_id = m.id AND x.organization_id = m.organization_id AND x.kind = 'to') AS to
       FROM flyttmail.email_events ev
       JOIN flyttmail.messages m ON m.id = ev.message_id AND m.organization_id = ev.organization_id
       JOIN flyttmail.domains d ON d.id = m.domain_id AND d.organization_id = m.organization_id
       LEFT JOIN flyttmail.recipients r ON r.id = ev.recipient_id AND r.organization_id = ev.organization_id
       WHERE ev.id = $1 AND ev.organization_id = $2`,
      [eventId, organizationId],
    )
  ).rows[0];
  if (!e) return undefined;
  return {
    object: 'event',
    id: e.id,
    type: eventType,
    created_at: e.occurred_at.toISOString(),
    data: {
      email_id: e.email_id,
      message_id: `<${e.email_id}@${e.domain_name}>`,
      recipient: e.recipient ?? '',
      to: e.to,
      from: e.from_address,
      subject: e.subject,
      stream: e.stream,
      tags: Array.isArray(e.tags) ? e.tags : [],
      ...details(e.type, e.data ?? {}),
    },
  };
}

/**
 * A domain event (migration 0007: a check that changed the domain's standing): `data` is the domain as that check
 * left it, with each record's status. The DNS values themselves are not repeated (the API lists them).
 */
async function domainPayload(db: pg.Pool | pg.PoolClient, organizationId: string, eventId: string, eventType: string): Promise<Json | undefined> {
  const v = (
    await db.query<{ id: string; checked_at: Date; details: { status: string; records: { purpose: string; type: string; name: string; status: string }[] }; domain_id: string; domain_name: string; created_at: Date; verified_at: Date | null }>(
      `SELECT v.id, v.checked_at, v.details, d.id AS domain_id, d.domain_name, d.created_at, d.verified_at
       FROM flyttmail.domain_verifications v JOIN flyttmail.domains d ON d.id = v.domain_id AND d.organization_id = v.organization_id
       WHERE v.id = $1 AND v.organization_id = $2`,
      [eventId, organizationId],
    )
  ).rows[0];
  if (!v) return undefined;
  return {
    object: 'event',
    id: v.id,
    type: eventType,
    created_at: v.checked_at.toISOString(),
    data: {
      object: 'domain',
      id: v.domain_id,
      name: v.domain_name,
      status: v.details.status,
      records: v.details.records.map((r) => ({ purpose: r.purpose, type: r.type, name: r.name, status: r.status })),
      created_at: v.created_at.toISOString(),
      verified_at: eventType === 'domain.verified' ? (v.verified_at?.toISOString() ?? v.checked_at.toISOString()) : null,
      last_checked_at: v.checked_at.toISOString(),
    },
  };
}
