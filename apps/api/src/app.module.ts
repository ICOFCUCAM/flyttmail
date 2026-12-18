import { Module, type DynamicModule } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { AccountController } from './account/account.controller.ts';
import { AdminController, AdminGuard } from './admin/admin.controller.ts';
import { ApiKeysController } from './api-keys/api-keys.controller.ts';
import { ApiKeysService } from './api-keys/api-keys.service.ts';
import { ApiKeyGuard } from './auth/api-key.guard.ts';
import { RateLimiter } from './auth/rate-limiter.ts';
import { ApiExceptionFilter } from './common/errors.ts';
import type { ApiConfig } from './config.ts';
import { CONFIG, Database, POOLS, type Pools } from './database.ts';
import { HealthController } from './health.controller.ts';
import { QuotaService } from './quota/quota.service.ts';

/**
 * WP 1.1 slice of the modular monolith (architecture spec §3): identity (API keys, authentication), tenant
 * (account, quotas), rate limits, and operator provisioning. Later modules (domains, sending, …) join here.
 */
@Module({})
export class AppModule {
  static forRoot(config: ApiConfig, pools: Pools): DynamicModule {
    return {
      module: AppModule,
      controllers: [HealthController, ApiKeysController, AccountController, AdminController],
      providers: [
        { provide: CONFIG, useValue: config },
        { provide: POOLS, useValue: pools },
        Database,
        RateLimiter,
        QuotaService,
        ApiKeysService,
        AdminGuard,
        { provide: APP_GUARD, useClass: ApiKeyGuard },
        { provide: APP_FILTER, useClass: ApiExceptionFilter },
      ],
    };
  }
}
