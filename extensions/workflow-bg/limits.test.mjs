// limits.mjs: the global concurrent-run cap (default 8, configurable via PI_WORKFLOW_BG_MAX_RUNS).
// Run: node limits.test.mjs
import { strict as assert } from "node:assert";
import { DEFAULT_MAX_CONCURRENT_RUNS, maxConcurrentRuns } from "./limits.mjs";

let pass = 0, fail = 0;
const eq = (label, got, want) => { try { assert.deepEqual(got, want); pass++; } catch { fail++; console.log(label, "got", JSON.stringify(got), "want", JSON.stringify(want)); } };
const throwsWith = (label, fn, part) => {
  try { fn(); fail++; console.log(label, "did not throw"); }
  catch (e) { if (String(e.message).includes(part)) pass++; else { fail++; console.log(label, "message", JSON.stringify(e.message), "missing", JSON.stringify(part)); } }
};

eq("default constant is 8", DEFAULT_MAX_CONCURRENT_RUNS, 8);
eq("unset env uses default 8", maxConcurrentRuns({}), 8);
eq("blank env uses default 8", maxConcurrentRuns({ PI_WORKFLOW_BG_MAX_RUNS: "  " }), 8);
eq("explicit 16 overrides the default", maxConcurrentRuns({ PI_WORKFLOW_BG_MAX_RUNS: "16" }), 16);
eq("explicit 1 is allowed", maxConcurrentRuns({ PI_WORKFLOW_BG_MAX_RUNS: "1" }), 1);
eq("surrounding spaces are trimmed", maxConcurrentRuns({ PI_WORKFLOW_BG_MAX_RUNS: " 4 " }), 4);
const invalid = [["zero", "0"], ["negative", "-1"], ["fraction", "2.5"], ["garbage", "many"], ["scientific notation", "1e2"]];
for (const [label, value] of invalid) {
  throwsWith(`${label} is rejected`, () => maxConcurrentRuns({ PI_WORKFLOW_BG_MAX_RUNS: value }), "PI_WORKFLOW_BG_MAX_RUNS");
}

console.log(pass + " passed, " + fail + " failed");
if (fail) process.exit(1);
