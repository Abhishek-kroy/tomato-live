// Health-aware pool of Gemini API keys.
//  - Token bucket per key: at most rpm requests per minute (refills continuously).
//  - A 429 puts the key in cooldown for Retry-After or cooldownSec.
//  - A circuit breaker opens after `breakerFailures` consecutive errors and closes after the cooldown.
//  - pick() returns the healthy key with the most tokens left, so load spreads across keys.
// Note: Gemini quotas are per Google Cloud project; keys from the same project share one quota.

export type KeyPoolOptions = { rpm: number; cooldownSec: number; breakerFailures: number };

type KeyState = { key: string; tokens: number; refilledAt: number; cooldownUntil: number; failures: number };

export class KeyPool {
  private readonly keys: KeyState[];

  constructor(keys: string[], private readonly opts: KeyPoolOptions, now = Date.now()) {
    this.keys = keys.map((key) => ({ key, tokens: opts.rpm, refilledAt: now, cooldownUntil: 0, failures: 0 }));
  }

  get size() {
    return this.keys.length;
  }

  private refill(k: KeyState, now: number) {
    const perMs = this.opts.rpm / 60000;
    k.tokens = Math.min(this.opts.rpm, k.tokens + (now - k.refilledAt) * perMs);
    k.refilledAt = now;
  }

  /** Takes one request token from the best available key, or returns null if none can be used now. */
  pick(now = Date.now(), exclude: Set<string> = new Set()): string | null {
    let best: KeyState | null = null;
    for (const k of this.keys) {
      if (exclude.has(k.key) || k.cooldownUntil > now) continue;
      this.refill(k, now);
      if (k.tokens < 1) continue;
      if (!best || k.tokens > best.tokens) best = k;
    }
    if (!best) return null;
    best.tokens -= 1;
    return best.key;
  }

  success(key: string) {
    const k = this.find(key);
    if (k) k.failures = 0;
  }

  /** Records a failure. rateLimited = HTTP 429; retryAfterSec from the server when given. */
  failure(key: string, rateLimited: boolean, now = Date.now(), retryAfterSec?: number) {
    const k = this.find(key);
    if (!k) return;
    k.failures += 1;
    if (rateLimited) {
      k.cooldownUntil = now + (retryAfterSec ?? this.opts.cooldownSec) * 1000;
    } else if (k.failures >= this.opts.breakerFailures) {
      k.cooldownUntil = now + this.opts.cooldownSec * 1000; // breaker open
      k.failures = 0;
    }
  }

  /** For health/ops: per-key state without the key itself. */
  status(now = Date.now()) {
    return this.keys.map((k, i) => {
      this.refill(k, now);
      return { index: i, tokens: Math.floor(k.tokens), cooling_down: k.cooldownUntil > now, failures: k.failures };
    });
  }

  private find(key: string) {
    return this.keys.find((k) => k.key === key);
  }
}
