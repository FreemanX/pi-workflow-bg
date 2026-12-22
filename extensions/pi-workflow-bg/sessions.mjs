// pi-workflow-bg sessions: session-file/lock paths, locks, run cleanup, startup sweep.
//
// Pure logic shared by runner.ts (locks, session files) and engine.ts (run-end cleanup).
// Plain .mjs so node can run it directly (node 16: no TS syntax, no node: specifiers
// beyond fs/os/path). runner.ts and engine.ts import this module; it imports nothing
// from them, so there is no cycle.
//
// Layout: <cacheDir>/sessions/*.jsonl and <cacheDir>/locks/*.lock, where cacheDir() defaults
// to ~/.cache/pi-workflow-bg (the same directory the engine's run records use).
// WFBG_CACHE_DIR overrides it (tests). Session files live only in this cache dir.
//
// Key kinds: explicit user keys (e.g. a coder plan key) live until the 7-day sweep;
// run-owned keys "r<runId>-<name>" (see runKey) are deleted when the run ends, on every
// terminal path, via removeRunSessions().
import { closeSync, mkdirSync, openSync, readFileSync, readdirSync, statSync, unlinkSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Session keys: same shape the preamble and runner validate (crafted keys must not escape). */
export const SESSION_KEY_RE = /^[A-Za-z0-9._-]{1,64}$/;
/** Session files older than this (by mtime) are swept on startup. */
export const SESSION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_SUFFIX = ".jsonl";
const LOCK_SUFFIX = ".lock";

export function cacheDir() {
  const override = (process.env.WFBG_CACHE_DIR ?? "").trim();
  if (override !== "") return override;
  return join(homedir(), ".cache", "pi-workflow-bg");
}

export const sessionsDir = () => join(cacheDir(), "sessions");
export const locksDir = () => join(cacheDir(), "locks");
export const lockPath = (key) => join(locksDir(), `${key}${LOCK_SUFFIX}`);
export const sessionFile = (key) => join(sessionsDir(), `${key}${SESSION_SUFFIX}`);

/** First whitespace-separated token of the lock content must be the holder's pid. */
export function lockPid(content) {
  const pid = Number.parseInt(String(content).split(/\s+/)[0] ?? "", 10);
  return Number.isFinite(pid) && pid > 0 ? pid : undefined;
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the pid exists but belongs to another user: still alive. Only ESRCH (no such
    // process) means stale; any other failure conservatively counts as alive so a live holder's
    // lock is never unlinked.
    return err?.code !== "ESRCH";
  }
}

/** True when the lock file at full names a live pid (a held lock sweep/cleanup must not take). */
function lockHeldByLivePid(full) {
  let pid;
  try {
    pid = lockPid(readFileSync(full, "utf8"));
  } catch {
    return false; // unreadable or gone: no live holder
  }
  return pid !== undefined && pidAlive(pid);
}

/**
 * Serialize calls sharing a sessionKey: exclusive-create the key's lock file (content is
 * "<pid> <runId?>": the holder's pid plus an optional diagnostic tail, currently the agent
 * label; lockPid reads only the first token) BEFORE the child runs. A lock held by a live pid
 * - a concurrent call in this process or another pi process - fails with `is in use`; a stale
 * lock (dead pid) is removed and creation retried once.
 *
 * Known limits: two processes clearing the same stale lock at the same moment can race (one may
 * unlink the other's fresh lock), and pid reuse can make a stale lock look alive. Both are rare;
 * the upgrade path is file/fcntl locks.
 */
export function acquireSessionLock(key, runId) {
  mkdirSync(locksDir(), { recursive: true });
  const path = lockPath(key);
  const flat = String(runId ?? "").replace(/\s+/g, " ").trim();
  const tail = flat === "" ? "" : ` ${flat}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}${tail}`);
      } finally {
        closeSync(fd);
      }
      return;
    } catch (err) {
      if (err?.code !== "EEXIST") throw err;
    }
    let pid;
    try {
      pid = lockPid(readFileSync(path, "utf8"));
    } catch {
      pid = undefined; // vanished under us: unlink below is a no-op, the retry re-checks
    }
    if (pid !== undefined && pidAlive(pid)) {
      throw new Error(`sessionKey "${key}" is in use by another call (pid ${pid})`);
    }
    try {
      unlinkSync(path);
    } catch {
      /* lost a race: the retry re-checks */
    }
  }
  // Two stale locks in a row means heavy contention, not a lone stale file: report in-use.
  let pid;
  try {
    pid = lockPid(readFileSync(path, "utf8"));
  } catch {
    pid = undefined;
  }
  throw new Error(`sessionKey "${key}" is in use by another call (pid ${pid ?? "unknown"})`);
}

function defaultWarn(msg) {
  try {
    console.error(msg);
  } catch {
    /* stderr gone: nothing else reachable */
  }
}

/**
 * Release failures waiting for the run log. releaseSessionLock cannot reach the run log
 * (no run handle crosses into RpcWorkflowAgent) and must not print to stderr from inside
 * the TUI process (extension code avoids console.error; only sweepOnce's startup warning
 * still uses it, where no run exists yet). So non-ENOENT failures queue here, and
 * engine.ts finish() drains the run's own entries onto run.logs next to the
 * removeRunSessions failure log.
 */
const MAX_RELEASE_WARNINGS = 200;
const releaseWarnings = [];

/**
 * Release a key's lock. Never throws (a release failure must not mask the run's own outcome);
 * a failure other than ENOENT is reported through log when given, or queued in releaseWarnings
 * (bounded) when no callback is provided. ENOENT (already gone) is not a failure.
 */
export function releaseSessionLock(key, log) {
  try {
    unlinkSync(lockPath(key));
  } catch (err) {
    if (err?.code === "ENOENT") return; // already gone: not a failure
    const msg = `pi-workflow-bg: failed to release session lock "${key}": ${err?.message ?? err}`;
    if (typeof log === "function") {
      try {
        log(msg);
        return;
      } catch {
        /* a throwing logger must not break the caller either; fall through to queue */
      }
    }
    releaseWarnings.push({ key: String(key), message: msg });
    if (releaseWarnings.length > MAX_RELEASE_WARNINGS) releaseWarnings.shift();
  }
}

/**
 * Take and remove queued release warnings for one run: entries whose key starts with
 * `r<runId>-`. Other runs' warnings stay queued until their own finish() drains them.
 */
export function takeWarnings(runId) {
  const prefix = `r${runId}-`;
  const out = [];
  for (let i = releaseWarnings.length - 1; i >= 0; i--) {
    if (releaseWarnings[i].key.startsWith(prefix)) out.unshift(releaseWarnings.splice(i, 1)[0].message);
  }
  return out;
}

/** Unlink every entry of dir matching wants(); missing dir means nothing to do. Returns the count. */
function removeMatching(dir, wants) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (err) {
    if (err?.code === "ENOENT") return 0;
    throw err;
  }
  let removed = 0;
  let firstError;
  for (const name of names) {
    if (!wants(name)) continue;
    try {
      unlinkSync(join(dir, name));
      removed++;
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      firstError ??= err; // keep deleting the rest; report afterwards
    }
  }
  if (firstError) throw firstError;
  return removed;
}

/**
 * End-of-run cleanup: delete every session file and stale lock whose key starts with
 * `r<runId>-`. Other runs' keys and explicit user keys are untouched. Locks still held by a
 * live pid are kept (at run end none should be held; a live hold means a call is in flight).
 * The liveness check then unlink shares acquireSessionLock's stale-lock race (see Known
 * limits there); a lost race only drops an already-dead lock.
 */
export function removeRunSessions(runId) {
  const prefix = `r${runId}-`;
  let removed = removeMatching(sessionsDir(), (name) => name.startsWith(prefix) && name.endsWith(SESSION_SUFFIX));
  removed += removeMatching(locksDir(), (name) =>
    name.startsWith(prefix) && name.endsWith(LOCK_SUFFIX) && !lockHeldByLivePid(join(locksDir(), name)));
  return removed;
}

/**
 * Startup sweep: delete session files older than maxAgeMs (by mtime) and locks no live pid
 * holds (dead pid, unreadable, or empty: the same stale rule acquireSessionLock applies).
 * Fresh files, live-pid locks, and anything without our suffixes are kept. Explicit user keys
 * live until they age out; run keys are normally gone already via removeRunSessions().
 * The liveness check then unlink shares acquireSessionLock's stale-lock race (see Known
 * limits there); a lost race only drops an already-dead lock.
 */
export function sweepSessions(opts = {}) {
  const now = opts.now ?? Date.now();
  const maxAgeMs = opts.maxAgeMs ?? SESSION_MAX_AGE_MS;
  const sessions = removeMatching(sessionsDir(), (name) => {
    if (!name.endsWith(SESSION_SUFFIX)) return false;
    let mtimeMs;
    try {
      mtimeMs = statSync(join(sessionsDir(), name)).mtimeMs;
    } catch {
      return false; // vanished or unreadable: leave it; next sweep retries
    }
    return now - mtimeMs > maxAgeMs;
  });
  const locks = removeMatching(locksDir(), (name) => {
    if (!name.endsWith(LOCK_SUFFIX)) return false;
    return !lockHeldByLivePid(join(locksDir(), name));
  });
  return { sessions, locks };
}

let swept = false;
/**
 * Run the sweep once per process (first launch calls this; later launches are no-ops).
 * Returns true when this call swept, false when a previous call already did. A failing sweep
 * warns on stderr but never breaks the launch it rides on.
 */
export function sweepOnce(opts = {}) {
  if (swept) return false;
  swept = true;
  try {
    sweepSessions(opts);
  } catch (err) {
    defaultWarn(`pi-workflow-bg: session sweep failed: ${err?.message ?? err}`);
  }
  return true;
}
