import { Body, Controller, Get, Headers, HttpCode, Inject, Param, Patch, Post, Query, Res } from '@nestjs/common';
import type { FastifyReply } from 'fastify';
import { Auth, RequireScope, SEND_SCOPE, type AuthContext } from '../auth/auth.ts';
import { EmailsService, type SendResult } from './emails.service.ts';

/** The contract's Emails operations (flyttmail-v1.yaml): send, batch, list, get, reschedule, cancel, events. */
@Controller('v1/emails')
export class EmailsController {
  constructor(@Inject(EmailsService) private readonly emails: EmailsService) {}

  private static reply(reply: FastifyReply, r: SendResult) {
    reply.status(r.status);
    if (r.replayed) reply.header('idempotency-replayed', 'true');
    return r.body;
  }

  @Post()
  @RequireScope(SEND_SCOPE)
  async send(@Auth() auth: AuthContext, @Body() body: unknown, @Headers('idempotency-key') key: string | undefined, @Res({ passthrough: true }) reply: FastifyReply) {
    return EmailsController.reply(reply, await this.emails.send(auth, body, key, false));
  }

  @Post('batch')
  @RequireScope(SEND_SCOPE)
  async batch(@Auth() auth: AuthContext, @Body() body: unknown, @Headers('idempotency-key') key: string | undefined, @Res({ passthrough: true }) reply: FastifyReply) {
    return EmailsController.reply(reply, await this.emails.send(auth, body, key, true));
  }

  @Get()
  list(@Auth() auth: AuthContext, @Query() query: Record<string, unknown>) {
    return this.emails.list(auth, query);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.emails.get(auth, id);
  }

  @Patch(':id')
  reschedule(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.emails.reschedule(auth, id, body);
  }

  @Post(':id/cancel')
  @HttpCode(200)
  cancel(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.emails.cancel(auth, id);
  }

  @Get(':id/events')
  events(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: Record<string, unknown>) {
    return this.emails.events(auth, id, query);
  }
}
