import { Inject, Injectable } from '@nestjs/common';
import type pg from 'pg';
import { ApiError } from '../common/errors.ts';
import { Database } from '../database.ts';

export interface Usage {
  emailsToday: number;
  emailsThisMonth: number;
}

/**
 * Sending quotas from the plan (plans.daily_emails, plans.monthly_emails; NULL = no limit), counted in
 * usage_records (metric emails_sent, one row per UTC day; the month is the sum of its days).
 *
 * `reserve` runs inside the caller's tenant transaction, so the reservation commits or rolls back with the
 * message it is for (the send path, WP 1.3). A per-organization advisory lock serialises reservations, so
 * concurrent sends can never exceed a limit.
 */
@Injectable()
export class QuotaService {
  constructor(@Inject(Database) private readonly db: Database) {}

  async reserve(client: pg.PoolClient, organizationId: string, count: number): Promise<void> {
    if (!Number.isInteger(count) || count < 1) throw new Error('reserve: count must be a positive whole number');
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended('flyttmail.quota:' || $1, 0))", [organizationId]);
    const limits = await client.query<{ daily_emails: number | null; monthly_emails: number | null }>(
      'SELECT p.daily_emails, p.monthly_emails FROM organizations o JOIN plans p ON p.id = o.plan_id',
    );
    const { daily_emails: daily, monthly_emails: monthly } = limits.rows[0];
    const used = await this.usageIn(client);
    if (daily !== null && used.emailsToday + count > daily) {
      throw new ApiError(429, 'quota_exceeded', `Daily sending quota reached (${daily} emails per day on this plan)`, [{ reason_code: 'daily_quota', message: `${used.emailsToday} of ${daily} emails used today` }], {
        'retry-after': String(await this.secondsUntil(client, 'day')),
      });
    }
    if (monthly !== null && used.emailsThisMonth + count > monthly) {
      throw new ApiError(429, 'quota_exceeded', `Monthly sending quota reached (${monthly} emails per month on this plan)`, [{ reason_code: 'monthly_quota', message: `${used.emailsThisMonth} of ${monthly} emails used this month` }], {
        'retry-after': String(await this.secondsUntil(client, 'month')),
      });
    }
    await client.query(
      `INSERT INTO usage_records (organization_id, metric, period_start, period_end, quantity)
       VALUES ($1, 'emails_sent', date_trunc('day', now(), 'UTC'), date_trunc('day', now(), 'UTC') + interval '1 day', $2)
       ON CONFLICT (organization_id, metric, period_start) DO UPDATE SET quantity = usage_records.quantity + EXCLUDED.quantity`,
      [organizationId, count],
    );
  }

  /** Gives back quota for emails that were reserved today and then not sent (e.g. every recipient suppressed). */
  async release(client: pg.PoolClient, organizationId: string, count: number): Promise<void> {
    await client.query(
      `UPDATE usage_records SET quantity = greatest(0, quantity - $2)
       WHERE organization_id = $1 AND metric = 'emails_sent' AND period_start = date_trunc('day', now(), 'UTC')`,
      [organizationId, count],
    );
  }

  usage(organizationId: string): Promise<Usage> {
    return this.db.tenant(organizationId, (c) => this.usageIn(c));
  }

  private async usageIn(client: pg.PoolClient): Promise<Usage> {
    const r = await client.query<{ today: string; month: string }>(
      `SELECT coalesce(sum(quantity) FILTER (WHERE period_start = date_trunc('day', now(), 'UTC')), 0) AS today,
              coalesce(sum(quantity), 0) AS month
       FROM usage_records WHERE metric = 'emails_sent' AND period_start >= date_trunc('month', now(), 'UTC')`,
    );
    return { emailsToday: Number(r.rows[0].today), emailsThisMonth: Number(r.rows[0].month) };
  }

  private async secondsUntil(client: pg.PoolClient, unit: 'day' | 'month'): Promise<number> {
    const r = await client.query<{ s: string }>(`SELECT ceil(extract(epoch FROM date_trunc($1, now(), 'UTC') + ('1 ' || $1)::interval - now())) AS s`, [unit]);
    return Math.max(1, Number(r.rows[0].s));
  }
}
