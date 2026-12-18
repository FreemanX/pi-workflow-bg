/**
 * Default-model resolution: env PI_WORKFLOW_BG_MODEL, else the current
 * session model, else one clear failure naming PI_WORKFLOW_BG_MODEL.
 * Also: flavors.json validation, step resolution, approval gate, and preamble generation.
 * Run: node flavors.test.mjs
 */
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APPROVAL_REFUSAL, DEFAULT_MODEL_SENTINEL, NO_DEFAULT_MODEL_MESSAGE, approvalDecision, flavorPreambleLine, loadFlavors, resolveDefaultModel, resolveFlavorModels, resolveModel, resolveSteps, sessionModelOf, validateFlavors } from "./flavors.mjs";
import vm from "node:vm";
let pass = 0, fail = 0;
const eq = (label, got, want) => { try { assert.deepEqual(got, want); pass++; } catch { fail++; console.log(label, "got", JSON.stringify(got), "want", JSON.stringify(want)); } };
const throws = (label, fn) => { try { fn(); fail++; console.log(label, "did not throw"); } catch (e) { eq(label, e.message, NO_DEFAULT_MODEL_MESSAGE); } };
eq("env beats session", resolveDefaultModel("anthropic/session-model", { PI_WORKFLOW_BG_MODEL: "openai/env-model" }), "openai/env-model");
eq("session when env unset", resolveDefaultModel("anthropic/session-model", {}), "anthropic/session-model");
throws("neither known fails naming PI_WORKFLOW_BG_MODEL", () => resolveDefaultModel(undefined, {}));
throws("blank env and no session fails", () => resolveDefaultModel(undefined, { PI_WORKFLOW_BG_MODEL: "  " }));
eq("pinned model stays", resolveModel("anthropic/pinned", "anthropic/session", {}), "anthropic/pinned");
eq("sentinel resolves to env", resolveModel(DEFAULT_MODEL_SENTINEL, "anthropic/session", { PI_WORKFLOW_BG_MODEL: "openai/env" }), "openai/env");
eq("sentinel resolves to session", resolveModel(DEFAULT_MODEL_SENTINEL, "anthropic/session", {}), "anthropic/session");
eq("unset resolves to session", resolveModel(undefined, "anthropic/session", {}), "anthropic/session");
eq("sessionModelOf builds provider/id", sessionModelOf({ model: { provider: "anthropic", id: "claude-x" } }), "anthropic/claude-x");
eq("sessionModelOf without model is undefined", sessionModelOf({}), undefined);
eq("sessionModelOf without id is undefined", sessionModelOf({ model: { provider: "anthropic" } }), undefined);
eq("flavor sentinel resolves, anthropic stays", resolveFlavorModels({ flavor: "default", models: { a: { model: DEFAULT_MODEL_SENTINEL, effort: "max" }, b: { model: "anthropic/kept", effort: "high" } } }, "anthropic/session", {}).models, { a: { model: "anthropic/session", effort: "max" }, b: { model: "anthropic/kept", effort: "high" } });
eq("flavor with error passes through", resolveFlavorModels({ error: "load fail" }, "anthropic/session", {}), { error: "load fail" });
// --- The flavor table and launch resolution (index.ts imports these). ---
const msg = (fn) => { try { fn(); return null; } catch (e) { return e.message; } };
const SHIPPED = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "workflows", "flavors.json");
{
  // Catches: shipping prefilled models (the file is a template the user fills in).
  const table = loadFlavors(SHIPPED);
  const models = Object.values(table.tiers).flatMap((t) => Object.values(t).map((e) => e.model));
  eq("shipped table: every tier model is the sentinel", [...new Set(models)], [DEFAULT_MODEL_SENTINEL]);
  eq("shipped table: no prefilled effort", Object.values(table.tiers).flatMap((t) => Object.values(t)).some((e) => e.effort !== undefined), false);
  for (const f of Object.keys(table.flavors)) eq("shipped flavor " + f + " resolves every step", Object.keys(resolveSteps(table, { flavor: f }).steps).sort(), Object.keys(table.steps).sort());
  eq("shipped: high-stakes needs approval, default does not", [resolveSteps(table, { flavor: "high-stakes" }).needsApproval, resolveSteps(table, {}).needsApproval], [true, false]);
  // End to end with the session model: the sentinel becomes the session model, no effort sent.
  const r = resolveSteps(table, {});
  eq("shipped + session model: every step runs on the session model", Object.values(resolveFlavorModels({ flavor: r.flavor, models: r.steps }, "acme/session", {}).models).every((m) => m.model === "acme/session" && m.effort === undefined), true);
}
{
  const t = { defaultFlavor: "d", approvalFlavors: ["hs"], tiers: { coder: { lo: { model: "a/lo" }, top: { model: "a/top", effort: "high" } } }, steps: { "coder-first": "coder" }, flavors: { d: { "coder-first": "lo" }, hs: { "coder-first": "top" } } };
  eq("default flavor, effort absent stays absent", resolveSteps(t, {}), { flavor: "d", steps: { "coder-first": { model: "a/lo" } }, needsApproval: false });
  eq("override by tier name; top tier needs approval", resolveSteps(t, { models: { "coder-first": "top" } }), { flavor: "d", steps: { "coder-first": { model: "a/top", effort: "high" } }, needsApproval: true });
  eq("override model/effort only: no approval", resolveSteps(t, { models: { "coder-first": { model: "b/x", effort: "low" } } }), { flavor: "d", steps: { "coder-first": { model: "b/x", effort: "low" } }, needsApproval: false });
  eq("unknown flavor names the flavors", msg(() => resolveSteps(t, { flavor: "nope" })), 'unknown flavor "nope" (flavors: d, hs)');
  eq("unknown step in models fails", msg(() => resolveSteps(t, { models: { bogus: "lo" } })), 'models names unknown step "bogus" (steps: coder-first)');
  eq("unknown tier in an override fails", msg(() => resolveSteps(t, { models: { "coder-first": "mid" } })), 'models.coder-first: role "coder" has no tier "mid" (has: lo, top)');
  eq("unknown override key fails", msg(() => resolveSteps(t, { models: { "coder-first": { modle: "x" } } })), 'models.coder-first: unknown key "modle" (tier, model, effort)');
  eq("a flavor missing a step fails validation", msg(() => validateFlavors({ ...t, flavors: { d: {} } })), 'flavors.json: flavors.d has no tier for step "coder-first"');
  eq("defaultFlavor must exist", msg(() => validateFlavors({ ...t, defaultFlavor: "x" })), "flavors.json: defaultFlavor must name a flavor (flavors: d, hs)");
  const dir = mkdtempSync(join(tmpdir(), "wfbg-flv-"));
  try {
    writeFileSync(join(dir, "f.json"), "{ not json");
    eq("unreadable table: one clear message", msg(() => loadFlavors(join(dir, "f.json"))).startsWith("cannot read flavors table"), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
// Approval gate.
eq("no approval needed: run", approvalDecision(false, {}), { action: "run" });
eq("approval with a dialog: ask", approvalDecision(true, { hasUI: true, canConfirm: true }), { action: "ask" });
eq("approval without a dialog: refuse", approvalDecision(true, { hasUI: false, canConfirm: false }).action, "refuse");
eq("refusal text says nothing started", APPROVAL_REFUSAL.includes("nothing was started"), true);
// The preamble line, run with a template-like body the way the engine compiles scripts.
{
  const line = flavorPreambleLine("1a2b3c4d", { flavor: "default", models: { reviewer: { model: "a/r", effort: "high" }, runner: { model: "a/n" } } });
  eq("preamble is one line", line.includes("\n"), false);
  const body = 'return { r: pick("reviewer"), n: pick("runner"), key: runKey("coder1"), flavor: flavorInfo.flavor, bad: (() => { try { pick("nope"); } catch (e) { return e.message; } })() };';
  const out = JSON.parse(JSON.stringify(vm.runInNewContext("(() => {" + line + "\n" + body + "})()"))); // vm objects have another realm's prototypes
  eq("pick spreads {model, effort}; effort only when set", [out.r, out.n], [{ model: "a/r", effort: "high" }, { model: "a/n" }]);
  eq("runKey is the run-owned, valid session key", [out.key, /^[A-Za-z0-9._-]{1,64}$/.test(out.key)], ["r1a2b3c4d-coder1", true]);
  eq("flavorInfo names the flavor; unknown step throws", [out.flavor, out.bad], ["default", 'unknown flavor step "nope"; steps: reviewer, runner']);
  const err = vm.runInNewContext("(() => {" + flavorPreambleLine("x", { error: "flavors.json: broken" }) + "\n" + 'try { pick("reviewer"); } catch (e) { return e.message; } })()');
  eq("a load error surfaces when the script picks", err, "flavors.json: broken");
}
console.log(pass + " passed, " + fail + " failed");
if (fail) process.exit(1);
