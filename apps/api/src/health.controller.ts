import { Controller, Get, Inject } from '@nestjs/common';
import { Public } from './auth/auth.ts';
import { ApiError } from './common/errors.ts';
import { Database } from './database.ts';

@Public()
@Controller('health')
export class HealthController {
  constructor(@Inject(Database) private readonly db: Database) {}

  /** Up only when the database answers. */
  @Get()
  async health() {
    try {
      await this.db.app.query('SELECT 1');
    } catch {
      throw new ApiError(503, 'service_unavailable', 'Database unavailable');
    }
    return { status: 'ok' };
  }
}
