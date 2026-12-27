// Rate limiting runs as one app-level onRequest hook. App-level hooks run before a route's own hooks,
// so every request is counted, including ones the auth check then rejects (the plugin's default
// per-route hook is added after the route's hooks, so 401/403 requests were never counted).
// Pattern from the @fastify/rate-limit README: global: false, then fastify.rateLimit() as a hook.
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { rateLimitKey } from './auth.js';

const WEBHOOK_URL = '/api/payments/webhook';
const SUPPORT_URL = '/api/support/ask';

export async function registerRateLimit(app: FastifyInstance, opts: { max: number; timeWindow: number; supportMax: number; redis?: Redis }) {
  await app.register(rateLimit, { max: opts.max, timeWindow: opts.timeWindow, redis: opts.redis, global: false, keyGenerator: rateLimitKey });
  const general = app.rateLimit();
  // The payment provider calls without a token, so its key is an IP; a separate group keeps other
  // unauthenticated traffic from the same IP from using up the webhook's limit.
  const webhook = app.rateLimit({ groupId: 'webhook' });
  // Each support question can cost an LLM call on a free quota, so it has its own, tighter per-user limit.
  const support = app.rateLimit({ groupId: 'support', max: opts.supportMax });
  app.addHook('onRequest', async (req, reply) => {
    const url = req.routeOptions.url;
    return (url === WEBHOOK_URL ? webhook : url === SUPPORT_URL ? support : general).call(app, req, reply);
  });
}
