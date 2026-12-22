// pi-workflow-bg deadline: check-in interval validation (contract: periodic + mandatory).
//
// Single source of truth for the 30..3000 s interval: index.ts calls
// checkinSecondsError for workflow_bg (background and wait paths) and
// workflow_bg_checkin instead of inline range checks.
//
// Plain ESM for node 16 (no TS): imported by the .ts files and tested directly
// under node.

/** Product minimum check-in interval, seconds. */
export const MIN_CHECKIN_S = 30;
/** Product maximum check-in interval, seconds (50 minutes: the longest gap between check-ins). */
export const MAX_CHECKIN_S = 3000;

/**
 * Effective validation minimum: WFBG_MIN_CHECKIN_S (a positive integer) lowers
 * ONLY the minimum so a live scenario can use a few seconds; unset, zero,
 * negative or garbage means the product minimum. Never raises the max.
 * Test hook; default stays 30.
 */
export function minCheckinS(env = process.env) {
  const raw = env == null ? undefined : env.WFBG_MIN_CHECKIN_S;
  if (raw === undefined || raw === null || String(raw).trim() === "") return MIN_CHECKIN_S;
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? n : MIN_CHECKIN_S;
}

function renderGot(seconds) {
  if (typeof seconds === "number" && Number.isNaN(seconds)) return "NaN";
  try {
    const s = JSON.stringify(seconds);
    return s === undefined ? String(seconds) : s;
  } catch {
    return String(seconds);
  }
}

/**
 * Null when seconds is a valid check-in interval (an integer min..3000, where
 * min is minCheckinS(env)), else the tool-error message. The message always
 * names the PRODUCT bounds (30 and 3000): the test hook only lowers
 * enforcement for live scenarios, never the contract the message states.
 */
export function checkinSecondsError(seconds, env = process.env) {
  const min = minCheckinS(env);
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < min || seconds > MAX_CHECKIN_S) {
    return `check-in interval must be an integer ${MIN_CHECKIN_S}..${MAX_CHECKIN_S} (seconds); got ${renderGot(seconds)}`;
  }
  return null;
}
