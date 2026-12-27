// Rate-limit keys: verified user, else IP; junk tokens can't open fresh buckets; the webhook has its own group.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { rateLimitKey, signToken } from '../src/auth.js';

let app: FastifyInstance;
const get = (url: string, token?: string) => app.inject({ method: 'GET', url, headers: token ? { authorization: `Bearer ${token}` } : {} });

beforeAll(async () => {
  app = Fastify();
  await app.register(rateLimit, { max: 2, timeWindow: 60_000, keyGenerator: rateLimitKey }); // in-memory store
  app.get('/a', async () => 'ok');
  app.get('/hook', { config: { rateLimit: { groupId: 'webhook' } } }, async () => 'ok');
  await app.ready();
});
afterAll(() => app.close());

describe('rate-limit key', () => {
  it('a different junk token each time does not get a fresh limit', async () => {
    const codes = [];
    for (let i = 0; i < 3; i++) codes.push((await get('/a', `junk-${i}`)).statusCode);
    expect(codes).toEqual([200, 200, 429]);
  });

  it('a verified user has their own limit, separate from the IP', async () => {
    const t = signToken({ id: 'u1', role: 'customer' });
    expect([(await get('/a', t)).statusCode, (await get('/a', t)).statusCode, (await get('/a', t)).statusCode]).toEqual([200, 200, 429]);
  });

  it('the webhook group is not used up by other unauthenticated calls', async () => {
    expect((await get('/a')).statusCode).toBe(429); // this IP's general bucket is spent
    expect((await get('/hook')).statusCode).toBe(200);
  });
});
