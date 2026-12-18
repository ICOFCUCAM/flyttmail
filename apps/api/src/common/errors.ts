import { ArgumentsHost, Catch, HttpException, Logger, type ExceptionFilter } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

/** The contract's stable error codes (ErrorCode in flyttmail-v1.yaml). */
export type ErrorCode =
  | 'bad_request'
  | 'unauthenticated'
  | 'forbidden'
  | 'not_found'
  | 'idempotency_conflict'
  | 'invalid_state'
  | 'already_exists'
  | 'validation_failed'
  | 'rate_limited'
  | 'quota_exceeded'
  | 'payload_too_large'
  | 'internal_error'
  | 'service_unavailable';

export interface FieldProblem {
  field: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
    readonly details?: object[],
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new ApiError(404, 'not_found', `${what} not found`);
export const validationFailed = (details: FieldProblem[]) => new ApiError(422, 'validation_failed', 'The request is invalid', details);

/** Errors raised by Fastify itself, before a route runs (body parsing, size, unknown route). */
function fromFastify(err: { statusCode?: number; code?: string; message?: string }): ApiError | undefined {
  if (err.code === 'FST_ERR_CTP_BODY_TOO_LARGE') return new ApiError(413, 'payload_too_large', 'The request body is too large');
  if (err.code?.startsWith('FST_ERR_CTP_')) return new ApiError(400, 'bad_request', err.code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' ? 'Unsupported Content-Type: send application/json' : 'Body is not valid JSON');
  if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return new ApiError(400, 'bad_request', 'Malformed request');
  return undefined;
}

/** Normalises any error to `{ error: { code, message, request_id, details? } }`. Never echoes internals. */
export function toApiError(err: unknown): ApiError {
  if (err instanceof ApiError) return err;
  if (err instanceof HttpException) {
    const status = err.getStatus();
    if (status === 404) return new ApiError(404, 'not_found', 'No such endpoint');
    if (status === 413) return new ApiError(413, 'payload_too_large', 'The request body is too large');
    if (status === 401) return new ApiError(401, 'unauthenticated', 'Missing or invalid API key');
    if (status === 403) return new ApiError(403, 'forbidden', 'Forbidden');
    if (status < 500) return new ApiError(400, 'bad_request', 'Malformed request');
  }
  const fastifyError = typeof err === 'object' && err !== null ? fromFastify(err as { statusCode?: number; code?: string }) : undefined;
  return fastifyError ?? new ApiError(500, 'internal_error', 'Something went wrong');
}

const logger = new Logger('Errors');

export function sendError(err: unknown, request: FastifyRequest, reply: FastifyReply): void {
  const e = toApiError(err);
  if (e.status >= 500) logger.error(`${request.id} ${request.method} ${request.routeOptions?.url ?? '?'}: ${(err as Error)?.stack ?? err}`);
  for (const [k, v] of Object.entries(e.headers)) reply.header(k, v);
  void reply
    .status(e.status)
    .header('content-type', 'application/json; charset=utf-8')
    .send({ error: { code: e.code, message: e.message, request_id: String(request.id), ...(e.details ? { details: e.details } : {}) } });
}

@Catch()
export class ApiExceptionFilter implements ExceptionFilter {
  catch(err: unknown, host: ArgumentsHost): void {
    const http = host.switchToHttp();
    sendError(err, http.getRequest<FastifyRequest>(), http.getResponse<FastifyReply>());
  }
}
