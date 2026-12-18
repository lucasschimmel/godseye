/** First automatic retry waits about this long; each further failure doubles it. */
export const JOB_RETRY_BASE_MS = 10_000;
/** No automatic retry waits longer than this (before jitter). */
export const JOB_RETRY_CAP_MS = 15 * 60 * 1000;
/** Symmetric jitter fraction that spreads retries of runs which failed together. */
export const JOB_RETRY_JITTER = 0.2;
/** Default cap of dispatched, still active runs per environment across all its definitions. */
export const DEFAULT_MAX_CONCURRENT_PER_ENVIRONMENT = 16;

/**
 * Delay before the retry that follows the failed attempt number `failedAttempt` (1-based):
 * `min(base * 2^(attempt-1), cap)` with ±20 % jitter. `random` returns a value in [0, 1).
 */
export function jobRetryDelayMs(failedAttempt: number, random: () => number = Math.random) {
  const exponent = Math.max(0, Math.min(failedAttempt - 1, 30));
  const base = Math.min(JOB_RETRY_BASE_MS * 2 ** exponent, JOB_RETRY_CAP_MS);
  const jitter = (random() * 2 - 1) * JOB_RETRY_JITTER;
  return Math.max(0, Math.round(base * (1 + jitter)));
}
