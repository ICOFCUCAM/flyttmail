import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AccountController } from './account/account.controller.ts';
import { AdminController, AdminGuard } from './admin/admin.controller.ts';
import { IpPoolsController, WarmupController } from './admin/warmup.controller.ts';
import { ApiKeysController } from './api-keys/api-keys.controller.ts';
import { ApiKeysService } from './api-keys/api-keys.service.ts';
import { ApiKeyGuard } from './auth/api-key.guard.ts';
import { RateLimiter } from './auth/rate-limiter.ts';
import { ApiExceptionFilter } from './common/errors.ts';
import type { ApiConfig } from './config.ts';
import { CONFIG, Database, POOLS, type Pools } from './database.ts';
import { LocalContentStore } from '@flyttmail/content-store';
import { DomainsController } from './domains/domains.controller.ts';
import { DomainsService } from './domains/domains.service.ts';
import { EmailsController } from './emails/emails.controller.ts';
import { ActivityController } from './emails/activity.controller.ts';
import { CONTENT_STORE, EmailsService } from './emails/emails.service.ts';
import { HealthController } from './health.controller.ts';
import { WebhookReplayController, WebhooksController } from './webhooks/webhooks.controller.ts';
import { WebhooksService } from './webhooks/webhooks.service.ts';
import { QuotaService } from './quota/quota.service.ts';

/**
 * WP 1.1 slice of the modular monolith (architecture spec §3): identity (API keys, authentication), tenant
 * (account, quotas), rate limits, operator provisioning (WP 1.1), sending domains (WP 1.2) and the send API (WP 1.3).
 * Later modules join here. Webhooks (WP 2.3) are endpoints and the delivery log; delivery is services/webhook-worker.
 */
@Module({})
export class AppModule {
  static forRoot(config: ApiConfig, pools: Pools): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, ApiKeysController, AccountController, DomainsController, EmailsController, ActivityController, AdminController, WarmupController, IpPoolsController, WebhooksController, WebhookReplayController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: POOLS, useValue: pools },
        Database,
        RateLimiter,
        QuotaService,
        ApiKeysService,
        { provide: CONTENT_STORE, useValue: new LocalContentStore(config.contentDir) },
        DomainsService,
        EmailsService,
        WebhooksService,
        AdminGuard,
        { provide: APP_GUARD, useClass: ApiKeyGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
    };
  }
}
