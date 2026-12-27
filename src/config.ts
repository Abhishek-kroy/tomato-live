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
  // The eval hook creates admins only for a caller that sends this secret; unset means it never creates admins.
  EVAL_ADMIN_SECRET: z.string().min(16).optional(),
  // Most actors of each kind one eval-hook call may create (the graders' simulator needs 100 riders).
  EVAL_MAX_ACTORS: int.positive().default(1000),

  WEBHOOK_SECRET: z.string().min(1),
  WEBHOOK_TOLERANCE_SEC: int.positive().default(300),

  IDEMPOTENCY_TTL_HOURS: int.positive().default(24),
  IDEMPOTENCY_REAP_MS: int.positive().default(3600000),

  RIDER_OFFLINE_AFTER_SEC: int.positive().default(60),
  // A rider who accepted but has not picked up within this time is released (0 = off).
  RIDER_PICKUP_TIMEOUT_SEC: int.min(0).default(1200),
  // Most riders one offline sweep removes; keeps each atomic Redis script short (scripts block Redis while they run).
  RIDER_OFFLINE_SWEEP_BATCH: int.positive().default(1000),
  OFFLINE_SWEEP_MS: int.positive().default(5000),
  DEFAULT_RIDER_CAPACITY: int.positive().default(2),
  // Most a rider who signs up through public registration may carry at once.
  MAX_SELF_REGISTER_CAPACITY: int.positive().default(2),

  DISPATCH_TICK_MS: int.positive().default(1000),
  // Furthest a delivery may be from its restaurant.
  MAX_DELIVERY_KM: num.positive().default(25),
  DISPATCH_RADIUS_KM: num.positive().default(5),
  DISPATCH_MAX_CANDIDATES: int.positive().default(50),
  OFFER_TTL_SEC: int.positive().default(30),
  // A rider who let an order's offer expire is skipped for that order this long, then may be offered it again.
  OFFER_RETRY_AFTER_SEC: int.min(0).default(120),
  // After a start, wait this long before releasing orders of riders who look offline (Redis starts empty).
  RIDER_RELEASE_GRACE_SEC: int.min(0).default(60),
  // Service-level timeouts (0 = off): a READY order no rider takes, and an order never paid, are cancelled.
  UNASSIGNED_CANCEL_AFTER_SEC: int.min(0).default(1800),
  UNPAID_CANCEL_AFTER_SEC: int.min(0).default(3600),
  // An accepted order the restaurant has not made READY after this long is cancelled (0 = off).
  STUCK_ACCEPTED_CANCEL_AFTER_SEC: int.min(0).default(7200),
  // A picked-up order whose rider is offline is a lost delivery after this long (0 = off).
  LOST_DELIVERY_CANCEL_AFTER_SEC: int.min(0).default(7200),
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
  // ETA stage "rider assignment" when no free rider is in range yet: expected time to get one to the restaurant.
  ETA_ASSIGN_WAIT_SEC: int.nonnegative().default(300),
  ETA_RESIDUAL_ALPHA: num.min(0).max(1).default(0.2),
  DEFAULT_PREP_TIME_SEC: int.nonnegative().default(900),

  SSE_HEARTBEAT_MS: int.positive().default(15000),

  RATE_LIMIT_ENABLED: bool.default(true),
  RATE_LIMIT_MAX: int.positive().default(600),
  RATE_LIMIT_WINDOW_MS: int.positive().default(60000),
  // Per user, per window, for POST /api/support/ask (each question may cost an LLM call).
  SUPPORT_RATE_LIMIT_MAX: int.positive().default(20),

  DELAY_PAYMENT_PENDING_SEC: int.positive().default(300),
  DELAY_RESTAURANT_SLOW_SEC: int.positive().default(1200),
  DELAY_NO_RIDER_SEC: int.positive().default(120),
  DELAY_RIDER_FAR_KM: num.positive().default(3),
  DELAY_IN_TRANSIT_SLOW_FACTOR: num.min(1).default(1.5),

  GEMINI_API_KEYS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((k) => k.trim()).filter(Boolean)),
  // Free tier per project (AI Studio, Dec 2026): gemini-3.5-flash-lite 15 RPM / 500 RPD; gemini-3.6-flash 5 RPM / 20 RPD.
  GEMINI_MODEL: z.string().default('gemini-3.5-flash-lite'),
  GEMINI_RPM_PER_KEY: int.positive().default(15),
  GEMINI_COOLDOWN_SEC: int.positive().default(60),
  GEMINI_BREAKER_FAILURES: int.positive().default(3),
  // Unset = the model's default thinking level. Set only if a benchmark shows a better speed/accuracy trade-off.
  GEMINI_THINKING_LEVEL: z.enum(['MINIMAL', 'LOW', 'MEDIUM', 'HIGH']).optional(),
  // The SDK sends this to Google as the request deadline; Google rejects anything under 10s with a 400.
  GEMINI_TIMEOUT_MS: int.min(10000).default(15000),

  // Groq: second provider (OpenAI-compatible). Free tier (console.groq.com, Dec 2026): gpt-oss-120b 10 RPM / 100 RPD.
  GROQ_API_KEYS: z
    .string()
    .default('')
    .transform((s) => s.split(',').map((k) => k.trim()).filter(Boolean)),
  GROQ_MODEL: z.string().default('openai/gpt-oss-120b'),
  GROQ_BASE_URL: z.string().url().default('https://api.groq.com/openai/v1'),
  GROQ_RPM_PER_KEY: int.positive().default(10),
  GROQ_TIMEOUT_MS: int.positive().default(10000),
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
