// allowlist.ts: which extensions a workflow child loads. A child must never load workflow-bg
// (then it has no workflow_bg tool and cannot start workflows). Real fs in a temp dir.
// Each case names the careless change it catches. Run: node allowlist.test.ts
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isWorkflowBgPath, resolveChildResources } from "./allowlist.ts";

let passed = 0;
const failures: string[] = [];
const eq = (name: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) passed += 1;
  else failures.push(`${name}\n     -> got ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};

const tmp = mkdtempSync(join(tmpdir(), "wfbg-allow-"));
try {
  const agent = join(tmp, "agent");
  const pkg = (name: string, entry: string) => {
    const d = join(agent, "packages", name);
    mkdirSync(join(d, "extensions"), { recursive: true });
    writeFileSync(join(d, "package.json"), JSON.stringify({ name, pi: { extensions: ["./extensions/" + entry] } }));
    writeFileSync(join(d, "extensions", entry), "export default () => {};\n");
    return d;
  };
  pkg("recovery", "recovery.ts");
  const own = pkg("workflow-bg", "index.ts");

  // Catches: children.json (or a user edit of it) giving children workflow_bg.
  const r = resolveChildResources(agent, ["packages/recovery", "packages/workflow-bg"], own);
  eq("workflow-bg entry dropped, the other kept", r.extensions.map((e) => e.slice(agent.length)), ["/packages/recovery/extensions/recovery.ts"]);
  eq("the drop is reported", r.skipped.some((p) => p.includes("workflow-bg never loads in a workflow child")), true);
  eq("an absolute path into workflow-bg is dropped too", resolveChildResources(agent, [join(own, "extensions", "index.ts")], own).extensions, []);

  // Catches: a symlinked install slipping past a plain string compare.
  symlinkSync(own, join(tmp, "wfbg-link"));
  eq("a path through a symlink still counts", isWorkflowBgPath(join(tmp, "wfbg-link", "extensions", "index.ts"), own), true);
  eq("a sibling with the same prefix does not", isWorkflowBgPath(join(agent, "packages", "workflow-bg-extra"), own), false);
  eq("the repo children.json defaults to empty and gives no workflow-bg path", resolveChildResources(agent), { extensions: [], skills: [], skipped: [] });

  // Catches: user allowlist at <agentDir>/workflows/children.json not taking precedence over bundled children.json.
  mkdirSync(join(agent, "workflows"), { recursive: true });
  writeFileSync(join(agent, "workflows", "children.json"), JSON.stringify({ extensions: ["packages/recovery", "packages/workflow-bg"] }));
  const fromUser = resolveChildResources(agent, undefined, own);
  eq("user workflows/children.json loads allowed entries and drops workflow-bg", fromUser.extensions.map((e) => e.slice(agent.length)), ["/packages/recovery/extensions/recovery.ts"]);
  eq("user workflows/children.json reports dropped workflow-bg", fromUser.skipped.some((p) => p.includes("workflow-bg never loads in a workflow child")), true);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("\nFAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
