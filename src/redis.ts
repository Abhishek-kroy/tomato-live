import { Redis } from 'ioredis';
import { config } from './config.js';

// BullMQ requires maxRetriesPerRequest: null on the connections it uses.
export function createRedis(): Redis {
  return new Redis(config.REDIS_URL, { maxRetriesPerRequest: null });
}

/** Shared client for commands (GEO, ZSET, PUBLISH). Subscribers need their own connection. */
export const redis = createRedis();
