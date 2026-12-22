// pi-workflow-bg panel: renderPanel(width, theme, ctx), a pure function of hub state plus the display parameters
// it needs (expanded flag, session id, ui cwd) that draws the live per-run/per-agent progress box above the editor.
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { contextLevel, fmtContext, msUntilCheckin } from "./context.mjs";
import { ago, counts, fmtTokens, hub, RUN_COLORS, shortModel, tokensOf, visibleRuns } from "./engine.ts";

const PANEL_AGENT_ROWS = 12; // agent-row budget shared by all visible runs
/** Fixed width of the `ctx NN% of ...` cell ("ctx 9.9% of 12.5k" fits; a rarer longer reading
 *  overflows into the activity's room, never truncated into a fake number). Below 100 columns
 *  the cell is dropped entirely so the activity keeps its room. */
const CTX_COL = 17;

export interface PanelCtx { expanded: boolean; sessionId: string; uiCwd?: string }

const fit = (text: string, width: number) => (visibleWidth(text) > width ? truncateToWidth(text, width, "…") : text);

function padCell(text: string, width: number): string {
  const fitted = fit(text, width);
  const pad = width - visibleWidth(fitted);
  return pad > 0 ? fitted + " ".repeat(pad) : fitted;
}

export function renderPanel(width: number, theme: any, ctx: PanelCtx): string[] {
  const w = Math.max(20, width);
  const lines: string[] = [];
  const shown = visibleRuns();
  const maxRows = shown.length <= 1 ? 8 : Math.max(2, Math.floor(PANEL_AGENT_ROWS / shown.length));
  for (const r of shown) {
    const c = counts(r);
    const stateColor = r.state === "running" ? "accent" : r.state === "done" ? "success" : r.state === "cancelled" ? "warning" : "error";
    const color = RUN_COLORS[r.color ?? ([...hub.runs.keys()].indexOf(r.id) % RUN_COLORS.length)];
    const where = ctx.uiCwd && r.cwd !== ctx.uiCwd ? ` · ${r.cwd.replace(process.env.HOME ?? "~", "~")}` : "";
    const origin = r.origin.id !== ctx.sessionId ? ` · from ${r.origin.label}` : "";
    // Running runs name their elapsed time and count down to the next periodic check-in, both
    // BEFORE the running/done/failed counts so fit() cuts the tail first. Finished runs keep the
    // plain elapsed time and no countdown; a run with no armed timer (wait:true not yet detached)
    // shows no countdown either. Below 100 columns the countdown shortens to `next 28m`.
    const elapsed = ago((r.endedAt ?? Date.now()) - r.startedAt);
    let timing = elapsed;
    if (r.state === "running") {
      timing = `running ${elapsed}`;
      const ms = msUntilCheckin(r.nextCheckinAt, Date.now());
      if (ms !== undefined) timing += w < 100 ? ` · next ${ago(ms)}` : ` · next check-in in ${ago(ms)}`;
    }
    const head = `${r.state === "running" ? "◆" : r.state === "done" ? "✓" : "✗"} ${r.name} [${r.id}]${where}${origin} · ${timing} · ${c.running} running, ${c.done} done${c.failed ? `, ${c.failed} failed` : ""}${r.phase ? ` · ${r.phase}` : ""}`;
    if (!ctx.expanded) { lines.push(fit(theme.fg(color, "▌") + " " + theme.fg(stateColor, head), w)); continue; }
    const title = ` ${head} `;
    // Open-right box: rows carry ANSI colour, so no right border to keep aligned.
    lines.push(theme.fg(color, fit("┌" + title + "─".repeat(Math.max(0, w - 1 - visibleWidth(title))), w)));
    const rows = [...r.agents.values()].sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || b.startedAt - a.startedAt);
    for (const a of rows.slice(0, maxRows)) {
      const glyph = a.state === "running" ? theme.fg("accent", "●") : a.state === "done" ? theme.fg("success", "✓") : theme.fg("error", "✗");
      // `<effort>:<model>`: the effort is never cut; the model name (the last `/` segment) is
      // truncated with `…` to fit the responsive column width.
      const col = w >= 150 ? 36 : w >= 120 ? 30 : 24;
      const short = shortModel(a.model);
      let modelCell: string;
      if (a.effort) {
        const room = Math.max(1, col - visibleWidth(a.effort) - 1); // 1 for the colon
        modelCell = `${a.effort}:${fit(short, room)}`;
      } else {
        modelCell = fit(short, col);
      }
      modelCell = padCell(modelCell, col);
      const labelCell = padCell(a.label, 18);
      const tok = a.usage ? fmtTokens(tokensOf(a.usage)).padStart(7) : " ".repeat(7);
      // Context-window cell: the live reading for running agents (warning >= 75%, error >= 90%),
      // the last known value dimmed once finished, `ctx -` while unknown, blank when a finished
      // agent never reported one. The activity (last) shrinks first under fit(); the effort:model
      // cell above is never cut for it.
      const showCtx = w >= 100;
      let ctxCell = "";
      if (showCtx) {
        const body = a.state === "running" || a.context ? `ctx ${fmtContext(a.context)}`.padEnd(CTX_COL) : " ".repeat(CTX_COL);
        const level = a.state === "running" && a.context ? contextLevel(a.context.percent) : "normal";
        ctxCell = theme.fg(level === "error" ? "error" : level === "warning" ? "warning" : "dim", body);
      }
      const detail = a.state === "failed" ? theme.fg("error", a.error ?? "failed") : a.state === "running" ? (a.activity ?? "starting") : theme.fg("dim", "done");
      const row = showCtx
        ? `${theme.fg(color, "│")} ${glyph} ${labelCell} ${theme.fg("dim", modelCell)} ${ago((a.endedAt ?? Date.now()) - a.startedAt).padStart(6)} ${theme.fg("dim", tok)}  ${ctxCell}  ${detail}`
        : `${theme.fg(color, "│")} ${glyph} ${labelCell} ${theme.fg("dim", modelCell)} ${ago((a.endedAt ?? Date.now()) - a.startedAt).padStart(6)} ${theme.fg("dim", tok)}  ${detail}`;
      lines.push(fit(row, w));
    }
    if (rows.length > maxRows) lines.push(fit(`${theme.fg(color, "│")}   ${theme.fg("dim", `+${rows.length - maxRows} more`)}`, w));
    if (rows.length === 0) lines.push(fit(`${theme.fg(color, "│")}   ${theme.fg("dim", "starting…")}`, w));
    lines.push(theme.fg(color, fit("└" + "─".repeat(Math.max(0, w - 1)), w)));
  }
  if (lines.length > 0) lines.push(fit(theme.fg("dim", " /wfbg toggles details · workflow_bg_status for logs"), w));
  return lines;
}
