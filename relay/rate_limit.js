/**
 * Bounded in-memory sliding-window rate limiter with lockout support.
 * Safe for single-instance Render deployments; swap for Redis when horizontally scaling.
 */

export class RateLimiter {
  constructor(maxKeys = 10_000) {
    this.maxKeys = maxKeys;
    this.buckets = new Map(); // key -> number[] timestamps
    this.lockouts = new Map(); // key -> unlockAtMs
  }

  check(key, maxHits, windowMs, now = Date.now()) {
    const unlockAt = this.lockouts.get(key);
    if (unlockAt && unlockAt > now) {
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((unlockAt - now) / 1000)),
        locked: true,
      };
    }
    if (unlockAt && unlockAt <= now) {
      this.lockouts.delete(key);
    }

    const cutoff = now - windowMs;
    let list = this.buckets.get(key);
    if (!list) {
      if (this.buckets.size >= this.maxKeys) this.sweep(now);
      list = [];
      this.buckets.set(key, list);
    }
    while (list.length > 0 && list[0] <= cutoff) {
      list.shift();
    }
    if (list.length >= maxHits) {
      const oldest = list[0];
      return {
        allowed: false,
        retryAfterSec: Math.max(1, Math.ceil((oldest + windowMs - now) / 1000)),
        locked: false,
      };
    }
    list.push(now);
    return { allowed: true, retryAfterSec: 0, locked: false };
  }

  lock(key, durationMs, now = Date.now()) {
    this.lockouts.set(key, now + durationMs);
  }

  sweep(now = Date.now()) {
    for (const [k, unlockAt] of this.lockouts.entries()) {
      if (unlockAt <= now) this.lockouts.delete(k);
    }
    const maxIdle = 60 * 60 * 1000;
    for (const [k, list] of this.buckets.entries()) {
      if (list.length === 0 || now - list[list.length - 1] > maxIdle) {
        this.buckets.delete(k);
      }
    }
    if (this.buckets.size > this.maxKeys) {
      const drop = this.buckets.size - this.maxKeys;
      let i = 0;
      for (const k of this.buckets.keys()) {
        this.buckets.delete(k);
        if (++i >= drop) break;
      }
    }
  }
}

export function expressRateLimit(limiter, { prefix, maxHits, windowMs, keyFn }) {
  return (req, res, next) => {
    const id = keyFn ? keyFn(req) : (req.device?.deviceId || req.ip || 'unknown');
    const result = limiter.check(`${prefix}:${id}`, maxHits, windowMs);
    if (!result.allowed) {
      res.setHeader('Retry-After', String(result.retryAfterSec));
      return res.status(429).json({
        error: result.locked ? 'Temporarily locked due to repeated failures' : 'Rate limit exceeded',
        retryAfterSec: result.retryAfterSec,
      });
    }
    return next();
  };
}
