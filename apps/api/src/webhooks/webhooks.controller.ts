import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { Auth, Public, type AuthContext } from '../auth/auth.ts';
import { AdminGuard } from '../admin/admin.controller.ts';
import { notFound, validationFailed } from '../common/errors.ts';
import { securityEvent } from '../common/security-events.ts';
import { objectBody, UUID } from '../common/validate.ts';
import { Database } from '../database.ts';
import { presentDelivery, WebhooksService } from './webhooks.service.ts';

@Controller('v1/webhooks')
export class WebhooksController {
  constructor(@Inject(WebhooksService) private readonly hooks: WebhooksService) {}

  @Post()
  @HttpCode(201)
  create(@Auth() auth: AuthContext, @Body() body: unknown) {
    return this.hooks.create(auth, body);
  }

  @Get()
  list(@Auth() auth: AuthContext, @Query() query: Record<string, unknown>) {
    return this.hooks.list(auth, query);
  }

  @Get(':id')
  get(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.hooks.get(auth, id);
  }

  @Patch(':id')
  update(@Auth() auth: AuthContext, @Param('id') id: string, @Body() body: unknown) {
    return this.hooks.update(auth, id, body);
  }

  @Delete(':id')
  remove(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.hooks.remove(auth, id);
  }

  @Post(':id/rotate-secret')
  @HttpCode(200)
  rotate(@Auth() auth: AuthContext, @Param('id') id: string) {
    return this.hooks.rotate(auth, id);
  }

  @Get(':id/deliveries')
  deliveries(@Auth() auth: AuthContext, @Param('id') id: string, @Query() query: Record<string, unknown>) {
    return this.hooks.deliveries(auth, id, query);
  }

  @Post(':id/deliveries/:deliveryId/replay')
  @HttpCode(200)
  replay(@Auth() auth: AuthContext, @Param('id') id: string, @Param('deliveryId') deliveryId: string) {
    return this.hooks.replay(auth, id, deliveryId);
  }
}

const DELIVERY = 'id, organization_id, event_id, event_type, status, attempts, last_status_code, last_error, next_attempt_at, created_at';

/**
 * Operator replay (WP 2.3), for support: a delivery is sent again, as it was first built and signed afresh, with the
 * same webhook-id so receivers that already have it drop it. Unlike the customer operation (contract v1.1,
 * replayWebhookDelivery) it also restarts a delivery that is still retrying.
 */
@Public()
@UseGuards(AdminGuard)
@Controller('admin')
export class WebhookReplayController {
  constructor(@Inject(Database) private readonly db: Database) {}

  @Post('webhook-deliveries/:id/replay')
  @HttpCode(200)
  replayOne(@Param('id') id: string) {
    if (!UUID.test(id)) throw notFound('Webhook delivery');
    return this.db.service(async (c) => {
      const d = (
        await c.query(
          `UPDATE flyttmail.webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, last_status_code = NULL, delivered_at = NULL
           WHERE id = $1 RETURNING ${DELIVERY}`,
          [id],
        )
      ).rows[0];
      if (!d) throw notFound('Webhook delivery');
      await securityEvent(c, d.organization_id, 'webhook.replayed', 'info', { delivery_ids: [id], by: 'operator' });
      return presentDelivery(d);
    });
  }

  /** Every failed delivery of one endpoint (optionally only those created since a time) goes again. */
  @Post('webhooks/:id/replay-failed')
  @HttpCode(200)
  replayFailed(@Param('id') id: string, @Body() body: unknown) {
    if (!UUID.test(id)) throw notFound('Webhook');
    const b = objectBody(body ?? {}, ['since']);
    const since = b.since === undefined ? null : typeof b.since === 'string' && !Number.isNaN(Date.parse(b.since)) ? new Date(b.since) : undefined;
    if (since === undefined) throw validationFailed([{ field: 'since', message: 'must be an ISO 8601 date-time' }]);
    return this.db.service(async (c) => {
      const e = (await c.query<{ organization_id: string }>('SELECT organization_id FROM flyttmail.webhook_endpoints WHERE id = $1', [id])).rows[0];
      if (!e) throw notFound('Webhook');
      const r = await c.query<{ id: string }>(
        `UPDATE flyttmail.webhook_deliveries SET status = 'pending', attempts = 0, next_attempt_at = now(), last_error = NULL, last_status_code = NULL
         WHERE endpoint_id = $1 AND organization_id = $2 AND status = 'failed' AND ($3::timestamptz IS NULL OR created_at >= $3) RETURNING id`,
        [id, e.organization_id, since],
      );
      await securityEvent(c, e.organization_id, 'webhook.replayed', 'info', { webhook_id: id, count: r.rowCount, since, by: 'operator' });
      return { object: 'list' as const, replayed: r.rowCount ?? 0 };
    });
  }
}
