// pi-workflow-bg limits: the global cap on concurrently running workflows.
// Single source of truth for the default and the env override; engine.ts resolves it on
// every startRun, so the env applies without /reload. Plain ESM so tests import it directly.

/** Default global cap on concurrently running workflows. */
export const DEFAULT_MAX_CONCURRENT_RUNS = 8;

/**
 * Effective cap: PI_WORKFLOW_BG_MAX_RUNS (a positive integer), else the default 8.
 * Throws a clear error on an invalid value so a typo never silently changes the limit.
 * @param {Record<string, string | undefined>} [env]
 * @returns {number}
 */
export function maxConcurrentRuns(env = process.env) {
  const raw = env == null ? undefined : env.PI_WORKFLOW_BG_MAX_RUNS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return DEFAULT_MAX_CONCURRENT_RUNS;
  const text = String(raw).trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(`workflow_bg: PI_WORKFLOW_BG_MAX_RUNS must be a positive integer; got ${JSON.stringify(String(raw))}`);
  }
  return n;
}
