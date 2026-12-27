import { defineConfig } from 'vitest/config';

// Tests run against real Postgres and Redis. Point them elsewhere with TEST_DATABASE_URL / TEST_REDIS_URL.
export default defineConfig({
  test: {
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000,
    env: {
      NODE_ENV: 'test',
      LOG_LEVEL: 'silent',
      DATABASE_URL: process.env.TEST_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5433/tomato_test',
      REDIS_URL: process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1',
      EVAL_HOOKS_ENABLED: 'true',
      EVAL_ADMIN_SECRET: 'test-admin-secret-16chars',
      RATE_LIMIT_ENABLED: 'false',
      JWT_SECRET: 'test-secret-at-least-16-chars',
      WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      GEMINI_API_KEYS: '',
      GROQ_API_KEYS: '',
      RIDER_RELEASE_GRACE_SEC: '0',
    },
  },
});
