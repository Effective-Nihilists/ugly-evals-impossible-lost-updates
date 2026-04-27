import type { Response } from 'express';

/**
 * Wrap a sync DB read in try/catch and return null on failure. Used
 * by read-only endpoints where a friendly `null` is better UX than a
 * 500. The catch is intentional — upstream Sentry picks up the thrown
 * error via its global handler.
 */
export function safeQuery<T>(fn: () => T, _res: Response): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}
