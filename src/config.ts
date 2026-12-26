// Every tunable comes from the environment (12-factor, "III. Config").
// The process refuses to start if a value is missing or invalid.
import 'dotenv/config';
import { z } from 'zod/v4';

const bool = z
  .enum(['true', 'false', '1', '0'])
  .transform((v) => v === 'true' || v === '1');
const num = z.coerce.number();
const int = z.coerce.number().int();

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: int.positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  PROCESS_ROLE: z.enum(['all', 'api', 'worker']).default('all'),

  DATABASE_URL: z.string().min(1),
  DATABASE_POOL_MAX: int.positive().default(20),
  REDIS_URL: z.string().min(1),

  JWT_SECRET: z.string().min(16),
  JWT_EXPIRES_IN: z.string().default('7d'),

  EVAL_HOOKS_ENABLED: bool.default(false),

  WEBHOOK_SECRET: z.string().min(1),
  WEBHOOK_TOLERANCE_SEC: int.positive().default(300),

  IDEMPOTENCY_TTL_HOURS: int.positive().default(24),

  RIDER_OFFLINE_AFTER_SEC: int.positive().default(60),
  OFFLINE_SWEEP_MS: int.positive().default(5000),
  DEFAULT_RIDER_CAPACITY: int.positive().default(2),

  DISPATCH_TICK_MS: int.positive().default(1000),
  DISPATCH_RADIUS_KM: num.positive().default(5),
  DISPATCH_MAX_CANDIDATES: int.positive().default(50),
  OFFER_TTL_SEC: int.positive().default(30),
  DISPATCH_PARTITION_H3_RES: int.min(0).max(15).default(0),
  OUTBOX_POLL_MS: int.positive().default(200),
  OUTBOX_BATCH_SIZE: int.positive().default(100),

  BATCHING_ENABLED: bool.default(true),
  BATCH_MAX_SIZE: int.min(1).default(2),
  BATCH_WINDOW_SEC: int.positive().default(120),
  BATCH_MAX_PICKUP_KM: num.nonnegative().default(0.5),
  BATCH_MAX_ANGLE_DEG: num.min(0).max(180).default(45),

  SURGE_ENABLED: bool.default(true),
  SURGE_H3_RES: int.min(0).max(15).default(8),
  SURGE_RATIO_THRESHOLD: num.positive().default(1.5),
  SURGE_RADIUS_MULTIPLIER: num.min(1).default(1.5),

  CITY_SPEED_KMPH: num.positive().default(20),
  ROUTE_CIRCUITY_FACTOR: num.min(1).default(1.3),
  ETA_BUFFER_SEC: int.nonnegative().default(60),
  ETA_RESIDUAL_ALPHA: num.min(0).max(1).default(0.2),
  DEFAULT_PREP_TIME_SEC: int.nonnegative().default(900),

  SSE_HEARTBEAT_MS: int.positive().default(15000),

  RATE_LIMIT_ENABLED: bool.default(true),
  RATE_LIMIT_MAX: int.positive().default(600),
  RATE_LIMIT_WINDOW_MS: int.positive().default(60000),

  DELAY_PAYMENT_PENDING_SEC: int.positive().default(300),
  DELAY_RESTAURANT_SLOW_SEC: int.positive().default(1200),
  DELAY_NO_RIDER_SEC: int.positive().default(120),
  DELAY_RIDER_FAR_KM: num.positive().default(3),
  DELAY_IN_TRANSIT_SLOW_FACTOR: num.min(1).default(1.5),

  GEMINI_API_KEYS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((k) => k.trim()).filter(Boolean)),
  GEMINI_MODEL: z.string().default('gemini-3.8-flash'),
  GEMINI_RPM_PER_KEY: int.positive().default(10),
  GEMINI_COOLDOWN_SEC: int.positive().default(60),
  GEMINI_BREAKER_FAILURES: int.positive().default(3),
  // The SDK sends this to Google as the request deadline; Google rejects anything under 10s with a 400.
  // Gemini 3 models think before answering; LOW keeps each tool round fast enough for the free tier.
  GEMINI_THINKING_LEVEL: z.enum(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']).default('LOW'),
  GEMINI_TIMEOUT_MS: int.min(10000).default(15000),
});

export type Config = z.infer<typeof schema>;

function load(): Config {
  const parsed = schema.safeParse(process.env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    // Fail fast: a misconfigured deploy should never start serving traffic.
    throw new Error(`Invalid environment configuration:\n${problems}`);
  }
  return parsed.data;
}

export const config = load();
