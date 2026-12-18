import { Injectable } from '@nestjs/common';

/**
 * Requests per second per API key, from the plan (plans.rate_per_second): a token bucket that refills at the
 * plan's rate and holds one second's worth, so short bursts up to the rate pass.
 *
 * Per process. With several API processes the effective limit is the rate × the number of processes until the
 * limiter moves to Redis with the queue core (WP 1.9).
 */
@Injectable()
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  /** Takes one request; returns the seconds to wait when the bucket is empty. */
  take(key: string, ratePerSecond: number, now = Date.now()): { ok: true } | { ok: false; retryAfterSeconds: number } {
    const b = this.buckets.get(key) ?? { tokens: ratePerSecond, at: now };
    b.tokens = Math.min(ratePerSecond, b.tokens + ((now - b.at) / 1000) * ratePerSecond);
    b.at = now;
    if (this.buckets.size > 100_000) this.buckets.clear(); // bounded memory; a reset only forgives one second
    this.buckets.set(key, b);
    if (b.tokens >= 1) {
      b.tokens -= 1;
      return { ok: true };
    }
    return { ok: false, retryAfterSeconds: Math.max(1, Math.ceil((1 - b.tokens) / ratePerSecond)) };
  }
}
