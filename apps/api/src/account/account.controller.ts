import { Controller, Get, Inject } from '@nestjs/common';
import { Auth, type AuthContext } from '../auth/auth.ts';
import { Database } from '../database.ts';
import { QuotaService } from '../quota/quota.service.ts';

@Controller('v1/account')
export class AccountController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(QuotaService) private readonly quota: QuotaService,
  ) {}

  /** The organization of the calling key, its plan limits and current usage (contract: getAccount). */
  @Get()
  async get(@Auth() auth: AuthContext) {
    const org = await this.db.tenant(auth.organizationId, async (c) => {
      const r = await c.query<{ id: string; name: string; plan_id: string; status: string; monthly_emails: number | null; daily_emails: number | null; rate_per_second: number; max_domains: number | null }>(
        'SELECT o.id, o.name, o.plan_id, o.status, p.monthly_emails, p.daily_emails, p.rate_per_second, p.max_domains FROM organizations o JOIN plans p ON p.id = o.plan_id',
      );
      return r.rows[0];
    });
    const usage = await this.quota.usage(auth.organizationId);
    return {
      object: 'account' as const,
      id: org.id,
      name: org.name,
      plan: org.plan_id,
      status: org.status,
      limits: { emails_per_month: org.monthly_emails, emails_per_day: org.daily_emails, requests_per_second: org.rate_per_second, domains: org.max_domains },
      usage: { emails_this_month: usage.emailsThisMonth, emails_today: usage.emailsToday },
    };
  }
}
