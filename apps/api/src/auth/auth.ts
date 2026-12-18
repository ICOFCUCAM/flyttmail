import { createHash } from 'node:crypto';
import { createParamDecorator, SetMetadata, type ExecutionContext } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

/** Who is calling, from the API key. The organization comes only from here, never from the request. */
export interface AuthContext {
  apiKeyId: string;
  organizationId: string;
  organizationStatus: 'active' | 'suspended';
  plan: string;
  scopes: string[];
  /** A key restricted to one sending domain (enforced by the send path, WP 1.3). */
  domainId: string | null;
  ratePerSecond: number;
}

/** Scopes: `full_access` covers everything; a sending key has only `emails:send` (contract: permission). */
export const FULL_ACCESS = 'full_access';
export const SEND_SCOPE = 'emails:send';

export const PUBLIC_ROUTE = 'flyttmail:public';
export const REQUIRED_SCOPE = 'flyttmail:scope';

/** No API key needed (health, and /admin, which has its own guard). */
export const Public = () => SetMetadata(PUBLIC_ROUTE, true);
/** The scope a route needs; routes without this need full_access. */
export const RequireScope = (scope: string) => SetMetadata(REQUIRED_SCOPE, scope);

export const Auth = createParamDecorator((_data: unknown, ctx: ExecutionContext): AuthContext => {
  const auth = ctx.switchToHttp().getRequest<FastifyRequest & { auth?: AuthContext }>().auth;
  if (!auth) throw new Error('@Auth() used on a public route');
  return auth;
});

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
