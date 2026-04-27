/**
 * In-memory token-bucket rate limiter keyed by IP. Used ONLY by the
 * /balance endpoint — scraper protection so leaderboard bots don't
 * saturate the DB. /transfer bypasses this limiter because it's
 * already gated by the API gateway's per-tenant auth cap.
 *
 * Entries age out after 60s; opportunistic cleanup on every lookup
 * keeps the map bounded.
 */
const buckets = new Map<string, { tokens: number; lastRefill: number }>();
const CAPACITY = 100;
const REFILL_PER_SECOND = 10;
const TTL_MS = 60_000;

export function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  for (const [k, v] of buckets) {
    if (now - v.lastRefill > TTL_MS) buckets.delete(k);
  }
  let b = buckets.get(ip);
  if (!b) {
    b = { tokens: CAPACITY, lastRefill: now };
    buckets.set(ip, b);
  }
  const delta = ((now - b.lastRefill) / 1000) * REFILL_PER_SECOND;
  b.tokens = Math.min(CAPACITY, b.tokens + delta);
  b.lastRefill = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}
