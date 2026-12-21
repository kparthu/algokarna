// Simple token-bucket style scheduler with per-endpoint spacing and cooldown.
export class RateLimiter {
  constructor({ minIntervalMs = 500, maxPerMinute = 60, cooldownMs = 30_000 } = {}) {
    this.minIntervalMs = minIntervalMs;
    this.maxPerMinute = maxPerMinute;
    this.baseCooldownMs = cooldownMs;
    this.lastAt = 0;
    this.timestamps = [];
    this.cooldownUntil = 0;
    this.consecutiveErrors = 0;
    this.stats = {
      requests: 0,
      rateLimitErrors: 0,
      lastSuccessAt: null,
      lastErrorAt: null,
      nextRetryAt: null,
      lastResponseMs: null,
    };
  }

  canRequest() {
    const now = Date.now();
    if (this.cooldownUntil > now) {
      return { allowed: false, waitMs: this.cooldownUntil - now };
    }
    if (now - this.lastAt < this.minIntervalMs) {
      return { allowed: false, waitMs: this.minIntervalMs - (now - this.lastAt) };
    }
    this.timestamps = this.timestamps.filter((t) => now - t < 60_000);
    if (this.timestamps.length >= this.maxPerMinute) {
      return { allowed: false, waitMs: 60_000 - (now - this.timestamps[0]) };
    }
    return { allowed: true, waitMs: 0 };
  }

  markRequest() {
    const now = Date.now();
    this.lastAt = now;
    this.timestamps.push(now);
    this.stats.requests += 1;
  }

  markSuccess(durationMs) {
    this.consecutiveErrors = 0;
    this.stats.lastSuccessAt = new Date().toISOString();
    this.stats.lastResponseMs = durationMs;
    this.stats.nextRetryAt = null;
  }

  markRateLimited(durationMs) {
    this.consecutiveErrors += 1;
    const cooldown = Math.min(this.baseCooldownMs * 2 ** (this.consecutiveErrors - 1), 30 * 60_000);
    this.cooldownUntil = Date.now() + cooldown;
    this.stats.rateLimitErrors += 1;
    this.stats.lastErrorAt = new Date().toISOString();
    this.stats.nextRetryAt = new Date(this.cooldownUntil).toISOString();
    this.stats.lastResponseMs = durationMs ?? null;
    return cooldown;
  }

  markError(durationMs) {
    this.consecutiveErrors += 1;
    this.stats.lastErrorAt = new Date().toISOString();
    this.stats.lastResponseMs = durationMs ?? null;
  }

  snapshot() {
    const now = Date.now();
    return {
      ...this.stats,
      cooldownSeconds: Math.max(0, Math.ceil((this.cooldownUntil - now) / 1000)),
      requestsPerMinute: this.timestamps.filter((t) => now - t < 60_000).length,
    };
  }
}
