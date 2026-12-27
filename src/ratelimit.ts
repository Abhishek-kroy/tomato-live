// Rate limiting runs as one app-level onRequest hook. App-level hooks run before a route's own hooks,
// so every request is counted, including ones the auth check then rejects (the plugin's default
// per-route hook is added after the route's hooks, so 401/403 requests were never counted).
// Pattern from the @fastify/rate-limit README: global: false, then fastify.rateLimit() as a hook.
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { rateLimitKey } from './auth.js';

const WEBHOOK_URL = '/api/payments/webhook';

export async function registerRateLimit(app: FastifyInstance, opts: { max: number; timeWindow: number; redis?: Redis }) {
  await app.register(rateLimit, { ...opts, global: false, keyGenerator: rateLimitKey });
  const general = app.rateLimit();
  // The payment provider calls without a token, so its key is an IP; a separate group keeps other
  // unauthenticated traffic from the same IP from using up the webhook's limit.
  const webhook = app.rateLimit({ groupId: 'webhook' });
  app.addHook('onRequest', async (req, reply) => (req.routeOptions.url === WEBHOOK_URL ? webhook : general).call(app, req, reply));
}
