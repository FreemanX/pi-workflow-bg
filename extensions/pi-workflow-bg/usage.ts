// pi-workflow-bg usage: builds the /wfbg-usage report, a Markdown table of the current session's runs
// (finished runs from their record files, plus this session's hub runs in any state: the hub is at
// least as fresh as the records) with per-run and total tokens.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fmtTokens, hub, modelLabel, tokensOf } from "./engine.ts";
import { cacheDir } from "./sessions.mjs";

interface Usage { input: number; output: number; cacheRead: number }
interface AgentLike { model?: string; effort?: string; usage?: Partial<Usage> }
interface Row { id: string; name: string; state: string; startedAt: number; agents: number; models: string[]; usage: Usage }

const ZERO: Usage = { input: 0, output: 0, cacheRead: 0 };
const add = (t: Usage, u?: Partial<Usage>): Usage => ({
  input: t.input + (Number(u?.input) || 0), output: t.output + (Number(u?.output) || 0), cacheRead: t.cacheRead + (Number(u?.cacheRead) || 0),
});
const esc = (s: string) => s.replace(/\|/g, "\\|");

function row(id: string, name: string, state: string, startedAt: number, agents: AgentLike[]): Row {
  return {
    id, name, state, startedAt, agents: agents.length,
    models: [...new Set(agents.map(modelLabel))], usage: agents.reduce((t, a) => add(t, a.usage), ZERO),
  };
}

/** Session start in ms: the session header timestamp, else the earliest entry timestamp, else 0 (no filtering). */
export function sessionStartMs(sm?: any): number {
  try {
    const ms = Date.parse(sm?.getHeader?.()?.timestamp);
    if (Number.isFinite(ms)) return ms;
  } catch { /* fall through to the entries */ }
  try {
    const times = (sm?.getEntries?.() ?? []).map((e: any) => Date.parse(e?.timestamp)).filter(Number.isFinite);
    if (times.length > 0) return Math.min(...times);
  } catch { /* no reliable session start */ }
  return 0;
}

/** Finished runs of this session: their record files (they outlive reloads and earlier pi processes). */
function recordRows(sessionId: string, dir: string, startMs: number): Row[] {
  let names: string[];
  try { names = readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { return []; }
  const rows: Row[] = [];
  for (const n of names) {
    const path = join(dir, n);
    let mtimeMs = 0;
    try { mtimeMs = statSync(path).mtimeMs; } catch { continue; } // deleted or unreadable after readdir: skip it
    // Fast path: a run of this session cannot have ended before the session started (stat is cheap,
    // reading and parsing every record is not); the origin.id check below stays authoritative.
    // Ceiling: still one stat per record file; if the cache dir grows unbounded, index runs by session or prune old records.
    if (startMs > 0 && mtimeMs < startMs) continue;
    let r: any;
    try {
      const text = readFileSync(path, "utf8");
      if (!text.includes(sessionId)) continue; // cheap filter before parsing
      r = JSON.parse(text);
    } catch { continue; }
    if (r?.origin?.id !== sessionId) continue;
    if (r?.id == null) continue;
    // Records written before startedAt existed: approximate it from the file time and the duration.
    const startedAt = Number(r.startedAt) || mtimeMs - (Number(r.durationMs) || 0);
    rows.push(row(String(r.id), String(r.name), String(r.state), startedAt, Array.isArray(r.agents) ? r.agents : []));
  }
  return rows;
}

export function usageReport(sessionId: string, dir: string = cacheDir(), startMs: number = 0): string {
  const byId = new Map(recordRows(sessionId, dir, startMs).map((r) => [r.id, r]));
  // The hub is at least as fresh as the records: overlay this session's hub runs in any state not
  // already listed (covers a run that finished after the record snapshot, or whose record is gone).
  for (const r of hub.runs.values()) {
    if (r.origin.id !== sessionId || byId.has(r.id)) continue;
    byId.set(r.id, row(r.id, r.name, r.state, r.startedAt, [...r.agents.values()]));
  }
  const rows = [...byId.values()].sort((a, b) => a.startedAt - b.startedAt);
  if (rows.length === 0) return "### Workflow usage: this session\n\nNo workflow runs in this session yet.";
  const total = rows.reduce((t, r) => add(t, r.usage), ZERO);
  const cells = (u: Usage) => `${fmtTokens(u.input)} | ${fmtTokens(u.output)} | ${fmtTokens(u.cacheRead)} | ${fmtTokens(tokensOf(u))}`;
  return [
    "### Workflow usage: this session",
    "",
    "| Run | State | Agents | Model | Input | Output | Cache read | Total |",
    "|---|---|---:|---|---:|---:|---:|---:|",
    ...rows.map((r) => `| ${esc(r.name)} [${esc(r.id)}] | ${r.state} | ${r.agents} | ${r.models.join(", ") || "-"} | ${cells(r.usage)} |`),
    `| **Total (${rows.length} run${rows.length === 1 ? "" : "s"})** | | ${rows.reduce((n, r) => n + r.agents, 0)} | | ${cells(total)} |`,
    "",
    "Total = input + output + cache read (cache writes not counted), as in the panel and result headers.",
  ].join("\n");
}
