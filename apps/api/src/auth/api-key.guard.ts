import { Inject, Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { FastifyRequest } from 'fastify';
import { ApiError } from '../common/errors.ts';
import { Database } from '../database.ts';
import { FULL_ACCESS, PUBLIC_ROUTE, REQUIRED_SCOPE, sha256, type AuthContext } from './auth.ts';
import { RateLimiter } from './rate-limiter.ts';

const unauthenticated = () => new ApiError(401, 'unauthenticated', 'Missing or invalid API key');
const READ_METHODS = new Set(['GET', 'HEAD']);

/**
 * Every route needs an API key unless marked @Public(). Order: authenticate, rate-limit, then the organization's
 * status and the key's scope.
 */
@Injectable()
export class ApiKeyGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(Database) private readonly db: Database,
    @Inject(RateLimiter) private readonly limiter: RateLimiter,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC_ROUTE, targets)) return true;
    const req = ctx.switchToHttp().getRequest<FastifyRequest & { auth?: AuthContext }>();

    const header = req.headers.authorization ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!/^fm_(live|test)_[A-Za-z0-9_-]{10,200}$/.test(token)) throw unauthenticated();

    // The only lookup before the tenant is known: a security-definer function that returns nothing for unknown,
    // revoked, expired or suspended keys and for closed organizations (DD-04).
    const found = await this.db.app.query<{ api_key_id: string; organization_id: string; domain_id: string | null; scopes: string[] }>(
      'SELECT api_key_id, organization_id, domain_id, scopes FROM flyttmail.authenticate_api_key($1)',
      [sha256(token)],
    );
    const key = found.rows[0];
    if (!key) throw unauthenticated();

    const org = await this.db.tenant(key.organization_id, async (c) => {
      // last_used_at at most once a minute, so authentication is not a write on every request.
      await c.query(
        "UPDATE api_keys SET last_used_at = now() WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')",
        [key.api_key_id],
      );
      const r = await c.query<{ status: AuthContext['organizationStatus'] | 'closed'; plan_id: string; rate_per_second: number }>(
        'SELECT o.status, o.plan_id, p.rate_per_second FROM organizations o JOIN plans p ON p.id = o.plan_id',
      );
      return r.rows[0];
    });
    if (!org || org.status === 'closed') throw unauthenticated();

    const auth: AuthContext = {
      apiKeyId: key.api_key_id,
      organizationId: key.organization_id,
      organizationStatus: org.status,
      plan: org.plan_id,
      scopes: key.scopes,
      domainId: key.domain_id,
      ratePerSecond: org.rate_per_second,
    };
    req.auth = auth;

    const rate = this.limiter.take(auth.apiKeyId, auth.ratePerSecond);
    if (!rate.ok) {
      throw new ApiError(429, 'rate_limited', `Too many requests: this plan allows ${auth.ratePerSecond} per second`, undefined, {
        'retry-after': String(rate.retryAfterSeconds),
      });
    }
    // A suspended organization can still read its data (to see why) but cannot change or send anything.
    if (auth.organizationStatus === 'suspended' && !READ_METHODS.has(req.method)) {
      throw new ApiError(403, 'forbidden', 'This organization is suspended pending review; contact support', [{ reason_code: 'organization_suspended', message: 'The organization is suspended; read requests still work' }]);
    }
    const scope = this.reflector.getAllAndOverride<string>(REQUIRED_SCOPE, targets) ?? FULL_ACCESS;
    if (!auth.scopes.includes(FULL_ACCESS) && !auth.scopes.includes(scope)) {
      throw new ApiError(403, 'forbidden', 'This API key can only send emails', [{ reason_code: 'scope_required', message: `This request needs the ${scope} permission` }]);
    }
    return true;
  }
}
