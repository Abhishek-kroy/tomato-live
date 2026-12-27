// Rate limiting: one app-level hook, keyed by verified user else IP; runs before auth; webhook has its own group.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { requireRole, signToken } from '../src/auth.js';
import { errorHandler } from '../src/errors.js';
import { registerRateLimit } from '../src/ratelimit.js';

let app: FastifyInstance;
const get = (url: string, token?: string) => app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });

beforeAll(async () => {
  app = Fastify();
  app.setErrorHandler(errorHandler);
  await registerRateLimit(app, { max: 2, timeWindow: 60_000, supportMax: 1 }); // in-memory store
  app.get('/open', async () => 'ok');
  app.get('/private', { onRequest: requireRole('customer') }, async () => 'ok');
  app.get('/api/payments/webhook', async () => 'ok');
  app.get('/api/support/ask', { onRequest: requireRole('customer') }, async () => 'ok');
  await app.ready();
});
afterAll(() => app.close());

describe('rate limiting', () => {
  it('counts requests the auth check rejects, and junk tokens share one bucket', async () => {
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await get('/private', `junk-${i}`)).statusCode);
    expect(codes).toEqual([401, 401, 429]);
  });

  it('a verified user has their own limit, separate from the IP', async () => {
    const t = signToken({ id: 'u1', role: 'customer' });
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await get('/private', t)).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('the webhook group is not used up by other unauthenticated calls', async () => {
    expect((await get('/open')).statusCode).toBe(429); // this IP's general bucket is spent
    expect((await get('/api/payments/webhook')).statusCode).toBe(200);
  });

  it('support questions have their own, tighter per-user limit', async () => {
    const t = signToken({ id: 'u2', role: 'customer' });
    expect((await get('/api/support/ask', t)).statusCode).toBe(200);
    expect((await get('/api/support/ask', t)).statusCode).toBe(429);
    expect((await get('/private', t)).statusCode).toBe(200); // the general limit is separate
  });
});
