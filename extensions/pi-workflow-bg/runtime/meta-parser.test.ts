// runtime/meta-parser.ts: every workflow script starts with `export const meta = {...}`.
// Catches: the header check naming anything but `meta` (an early version exported "acme",
// which rejected every template). Run: node meta-parser.test.ts
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWorkflowScript } from "./meta-parser.ts";

let passed = 0;
const failures: string[] = [];
const eq = (name: string, got: unknown, want: unknown) => {
  if (JSON.stringify(got) === JSON.stringify(want)) passed += 1;
  else failures.push(`${name}\n     -> got ${JSON.stringify(got)}\n     want ${JSON.stringify(want)}`);
};
const msg = (fn: () => unknown) => { try { fn(); return null; } catch (e) { return (e as Error).message; } };

const workflowsDir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "workflows");
for (const t of ["dev-quick", "parallel-research"]) {
  const file = join(workflowsDir, `${t}.js`);
  eq(`shipped template ${t} exists`, existsSync(file), true);
  const { meta } = parseWorkflowScript(readFileSync(file, "utf8"));
  eq(`shipped template ${t} parses with matching name`, meta.name, t);
}
eq("a minimal script parses", parseWorkflowScript('export const meta = { name: "t", description: "d" };\nreturn 1;\n').meta, { name: "t", description: "d" });
eq("another export name is refused", msg(() => parseWorkflowScript('export const other = { name: "t", description: "d" };\n')), "meta export must declare `meta`");
eq("let is refused", msg(() => parseWorkflowScript('export let meta = { name: "t", description: "d" };\n')), "meta export must be `export const meta = ...`");

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log("\nFAILURES:\n  " + failures.join("\n  "));
  process.exit(1);
}
