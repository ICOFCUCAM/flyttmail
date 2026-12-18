import 'reflect-metadata';
import { randomBytes } from 'node:crypto';
import { NestFactory } from '@nestjs/core';
import { FastifyAdapter, type NestFastifyApplication } from '@nestjs/platform-fastify';
import { AppModule } from './app.module.ts';
import { sendError } from './common/errors.ts';
import type { ApiConfig } from './config.ts';
import { createPools, type Pools } from './database.ts';

/** Builds the API (used by main.ts and the tests). Pools default to ones made from the config. */
export async function createApp(config: ApiConfig, pools: Pools = createPools(config)): Promise<NestFastifyApplication> {
  const adapter = new FastifyAdapter({
    bodyLimit: config.bodyLimitBytes,
    // Our own ids: never trust a client-supplied request id.
    genReqId: () => `req_${randomBytes(9).toString('base64url')}`,
    requestIdHeader: false,
    trustProxy: true,
    logger: false,
  });
  const app = await NestFactory.create<NestFastifyApplication>(AppModule.forRoot(config, pools), adapter, { logger: ['error', 'warn'] });
  const fastify = app.getHttpAdapter().getInstance();
  // Every response carries X-Request-Id (contract), errors included.
  fastify.addHook('onRequest', async (req, reply) => {
    reply.header('x-request-id', req.id);
  });
  // Errors raised by Fastify before Nest runs (unparseable JSON, body too large) get the contract's error shape too.
  // Unknown routes reach ApiExceptionFilter through Nest's own not-found handler. This replaces the handler
  // Nest installs, so Fastify prints FSTWRN004 once at start: expected.
  fastify.setErrorHandler((err, req, reply) => sendError(err, req, reply));
  await app.init();
  return app;
}
