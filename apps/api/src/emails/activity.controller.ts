import { Controller, Get, Inject, Query } from '@nestjs/common';
import { Auth, type AuthContext } from '../auth/auth.ts';
import { EmailsService } from './emails.service.ts';

/** The contract's listActivity (v1.2): the organization's email events in one feed, newest first. */
@Controller('v1/activity')
export class ActivityController {
  constructor(@Inject(EmailsService) private readonly emails: EmailsService) {}

  @Get()
  list(@Auth() auth: AuthContext, @Query() query: Record<string, unknown>) {
    return this.emails.activity(auth, query);
  }
}
