// pi-workflow-bg child-runtime: orphan reaping for workflow children (killToolGroups plus the PI_CHILD_AGENT
// exit-handler arming). It stays importable on its own and must not import pi or engine code, because children
// load it directly via `-e`.
// Portable: the process table comes from `ps`, which exists on macOS (BSD ps) and
// Linux (GNU ps) with the same -o columns.
import { execFileSync } from "node:child_process";

/**
 * Kill the process group of each DIRECT child of this process (the child's running tools).
 * Synchronous: runs in a `process.once("exit")` handler.
 * Only direct children are targeted, so background daemons a tool deliberately detached (already reparented) are unaffected.
 */
export function killToolGroups(): void {
  let out: string;
  try {
    out = execFileSync("ps", ["-eo", "pid=,ppid=,pgid=,comm="], { encoding: "utf8" });
  } catch {
    return;
  }
  for (const line of out.split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    const pgid = Number(parts[2]);
    if (!Number.isFinite(pid) || ppid !== process.pid) continue;
    try {
      process.kill(pgid === pid ? -pgid : pid, "SIGKILL");
    } catch {
      /* ignore: already gone or no permission */
    }
  }
}

if (process.env.PI_CHILD_AGENT === "1") process.once("exit", killToolGroups);

/**
 * No-op extension factory: pi's `-e` loader requires a default-exported factory function.
 * The reaper arms at module top level (above), so this body stays empty.
 */
export default function childRuntime(_pi: any): void {}
