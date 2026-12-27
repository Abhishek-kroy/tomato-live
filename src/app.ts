import Fastify, { type FastifyBaseLogger, type FastifyInstance } from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { jsonSchemaTransform, serializerCompiler, validatorCompiler } from '@fastify/type-provider-zod';
import { config } from './config.js';
import { errorBody, errorHandler } from './errors.js';
import { redis } from './redis.js';
import { pool } from './db/pool.js';
import { registerRateLimit } from './ratelimit.js';
import { logger } from './logger.js';

export type Route = (app: FastifyInstance) => Promise<void> | void;

export async function buildApp(routes: Route[]): Promise<FastifyInstance> {
  // Cast: pino's own Logger type is wider than Fastify's logger interface; at runtime they're the same object.
  const app = Fastify({ loggerInstance: logger as FastifyBaseLogger });
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler(errorHandler);
  app.setNotFoundHandler((req, reply) =>
    reply.status(404).send(errorBody('NOT_FOUND', `Route ${req.method} ${req.url} not found`)),
  );

  // Bodies must be JSON: without Fastify's text/plain parser, a JSON body sent as text/plain gets 415, not 400.
  app.removeContentTypeParser('text/plain');
  // The payment webhook signature covers the raw bytes, so keep them alongside the parsed JSON.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as { rawBody?: string }).rawBody = body as string;
    try {
      done(null, body === '' ? {} : JSON.parse(body as string));
    } catch {
      done(Object.assign(new Error('Body is not valid JSON'), { statusCode: 400, code: 'INVALID_JSON' }), undefined);
    }
  });

  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato Live API', description: 'Order dispatch and live tracking backend', version: '1.0.0' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
      security: [{ bearer: [] }],
    },
    transform: jsonSchemaTransform,
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });

  if (config.RATE_LIMIT_ENABLED) {
    // Shared Redis store so the limit holds across instances. Keyed by verified user, else IP (see rateLimitKey).
    await registerRateLimit(app, { max: config.RATE_LIMIT_MAX, timeWindow: config.RATE_LIMIT_WINDOW_MS, supportMax: config.SUPPORT_RATE_LIMIT_MAX, redis });
  }

  // The bare live link opens the API docs, so a person clicking it sees the API, not a 404.
  app.get('/', { schema: { hide: true } }, async (_req, reply) => reply.redirect('/docs'));

  app.get('/health', { schema: { hide: true } }, async () => {
    await pool.query('SELECT 1');
    await redis.ping();
    return { ok: true };
  });

  for (const route of routes) await app.register(route);
  return app;
}
