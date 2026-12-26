import { Redis } from 'ioredis';
import { config } from './config.js';
import { moduleLogger } from './logger.js';

const log = moduleLogger('redis');

// BullMQ requires maxRetriesPerRequest: null on the connections it uses.
export function createRedis(): Redis {
  const client = new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
  // ioredis retries on its own; these lines show when it drops and comes back.
  client.on('error', (err) => log.error({ err: err.message }, 'redis error'));
  client.on('reconnecting', (ms: number) => log.warn({ in_ms: ms }, 'redis reconnecting'));
  return client;
}

/** Shared client for commands (GEO, ZSET, PUBLISH). Subscribers need their own connection. */
export const redis = createRedis();
