/**
 * Per-IP request limiter stored in process memory.
 *
 * No shared KV or Redis is configured. Each serverless instance keeps its own
 * counters, and a newly started instance starts at zero. That is enough to
 * slow a single client hammering one instance. It is not a global quota.
 *
 * Limits (per IP, per instance):
 * - `/api/search`: 80 requests in 10 minutes
 * - `/api/streetview`: 120 requests in 10 minutes
 */

export const SEARCH_RATE_LIMIT = 80;
export const STREETVIEW_RATE_LIMIT = 120;
export const RATE_WINDOW_MS = 10 * 60 * 1000;

interface Bucket {
  hits: number[];
}

const buckets = new Map<string, Bucket>();

export function clientIp(forwardedFor: string | null): string {
  const first = forwardedFor?.split(",")[0]?.trim();
  return first || "unknown";
}

export function takeRateLimit(
  key: string,
  limit: number,
  windowMs = RATE_WINDOW_MS,
  now = Date.now(),
): { ok: true } | { ok: false; retryAfterSec: number } {
  const bucket = buckets.get(key) ?? { hits: [] };
  bucket.hits = bucket.hits.filter((at) => now - at < windowMs);
  if (bucket.hits.length >= limit) {
    buckets.set(key, bucket);
    const retryAfterSec = Math.max(1, Math.ceil((bucket.hits[0] + windowMs - now) / 1000));
    return { ok: false, retryAfterSec };
  }
  bucket.hits.push(now);
  buckets.set(key, bucket);
  return { ok: true };
}

export function resetRateLimits(): void {
  buckets.clear();
}
