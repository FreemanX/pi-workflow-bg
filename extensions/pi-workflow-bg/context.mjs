// pi-workflow-bg context: per-agent context-window usage (percent + window size) and the
// check-in countdown. Pure helpers shared by the runner (parsing), the engine (describe,
// record) and the panel (cells, header countdown).
//
// Plain ESM for node 16 (no TS): imported by the .ts files and tested directly under node.

/**
 * Parse a get_session_stats response into { tokens, window, percent }.
 *
 * Shape: { type: "response", command: "get_session_stats", success: true,
 *          data: { contextUsage: { tokens, contextWindow, percent } } }.
 * contextUsage is omitted when no model/window is available, and tokens/percent may be null
 * until a fresh assistant response provides usage data.
 * Returns undefined for all of those plus garbage: the caller shows `ctx -`, never a fake
 * number. Percent is kept as the raw float (e.g. 1.2696); display rounds it in fmtPercent.
 * A missing percent is NOT recomputed from tokens/window: only the child's own estimate counts.
 */
export function parseContextUsage(msg) {
  const cu = msg?.data?.contextUsage ?? msg?.contextUsage;
  if (cu === null || typeof cu !== "object" || Array.isArray(cu)) return undefined;
  // Explicit null check first: Number(null) is 0, which would fake a 0% reading when unknown.
  if (cu.tokens === null || cu.tokens === undefined) return undefined;
  if (cu.contextWindow === null || cu.contextWindow === undefined) return undefined;
  if (cu.percent === null || cu.percent === undefined) return undefined;
  const tokens = Number(cu.tokens);
  const window = Number(cu.contextWindow);
  const percent = Number(cu.percent);
  if (!Number.isFinite(tokens) || tokens < 0) return undefined;
  if (!Number.isFinite(window) || window <= 0) return undefined;
  if (!Number.isFinite(percent) || percent < 0) return undefined;
  return { tokens, window, percent };
}

/** fmtTokens-style window size without the trailing ".0": 200000 -> "200k", 1007997 -> "1M". */
export function fmtWindow(n) {
  if (!Number.isFinite(n)) return "?";
  if (n < 1000) return `${n}`;
  const trim = (s) => s.replace(/\.0$/, "");
  if (n < 1e6) return `${trim((n / 1e3).toFixed(1))}k`;
  return `${trim((n / 1e6).toFixed(1))}M`;
}

/** Percent for display: one decimal below 10% ("1.3%"), an integer from 10% up ("34%"). */
export function fmtPercent(p) {
  const r = Math.round(p * 10) / 10;
  return (r < 10 ? r.toFixed(1) : String(Math.round(r))) + "%";
}

/** "34% of 200k", or "-" when unknown (never called out as a number then). */
export function fmtContext(c) {
  if (!c || typeof c !== "object") return "-";
  const { tokens, window, percent } = c;
  if (!Number.isFinite(tokens) || !Number.isFinite(window) || !Number.isFinite(percent)) return "-";
  return `${fmtPercent(percent)} of ${fmtWindow(window)}`;
}

/** Cell colour level: warning >= 75%, error >= 90%. */
export function contextLevel(percent) {
  if (!Number.isFinite(percent)) return "normal";
  if (percent >= 90) return "error";
  if (percent >= 75) return "warning";
  return "normal";
}

/**
 * Milliseconds until the next periodic check-in, or undefined when the run has no timer
 * (a wait:true run that has not detached): the panel then shows no countdown, never a
 * bogus value. Clamped at 0: between the timer firing and the re-arm the time can briefly
 * be past (armCheckin sets nextCheckinAt before emitting, so normally ~one interval away).
 */
export function msUntilCheckin(nextCheckinAt, now = Date.now()) {
  if (typeof nextCheckinAt !== "number" || !Number.isFinite(nextCheckinAt)) return undefined;
  return Math.max(0, nextCheckinAt - now);
}
