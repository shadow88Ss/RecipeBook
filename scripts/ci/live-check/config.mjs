// Live verification sweep — credentials and time budget.

export const CREDENTIAL_NAMES = Object.freeze(['LIVE_CHECK_EMAIL', 'LIVE_CHECK_PASSWORD']);

/** Credentials of the dedicated DEV test account, from the `live-check` environment secrets only. */
export function readCredentials(env) {
  const missing = CREDENTIAL_NAMES.filter((n) => !String(env[n] ?? '').trim());
  if (missing.length) return { ok: false, missing };
  return { ok: true, email: env.LIVE_CHECK_EMAIL.trim(), password: env.LIVE_CHECK_PASSWORD };
}

// The job has timeout-minutes: 15. The script must end well before that:
// total 11 min by default, of which the last 2 min are reserved for clean-up.
export const DEFAULT_DEADLINE_MS = 11 * 60_000;
export const CLEANUP_RESERVE_MS = 2 * 60_000;
// After SIGINT the runner kills the process about 10 s later.
export const INTERRUPT_CLEANUP_MS = 8_000;

export function budget(env) {
  const raw = Number(env.LIVE_CHECK_DEADLINE_MS);
  const total = Number.isFinite(raw) && raw > 0 ? Math.min(raw, DEFAULT_DEADLINE_MS) : DEFAULT_DEADLINE_MS;
  const cleanupMs = Math.min(CLEANUP_RESERVE_MS, Math.floor(total / 2));
  return { totalMs: total, sweepMs: total - cleanupMs, cleanupMs, interruptCleanupMs: Math.min(INTERRUPT_CLEANUP_MS, cleanupMs) };
}
