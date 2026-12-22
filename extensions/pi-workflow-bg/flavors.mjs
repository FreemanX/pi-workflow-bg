// pi-workflow-bg flavors: model + thinking level per step.
//
// Single logic source for flavor resolution: the engine resolves ALL steps once at launch
// (index.ts) from args.flavor + args.models + the table at <agentDir>/workflows/flavors.json,
// and embeds the resolved map as JSON in the script preamble (roles.ts). `pick` in a script
// only looks the map up; there is deliberately no second resolver.
//
// Plain ESM for node 16 (no TS): imported by the .ts files and tested directly under node.

import { readFileSync } from "node:fs";


/** Sentinel in flavors.json for the engine default: the engine resolves it, never sends it to a provider. */
export const DEFAULT_MODEL_SENTINEL = "__WORKFLOW_BG_DEFAULT__";
/** One clear failure when no default model is known: names PI_WORKFLOW_BG_MODEL. */
export const NO_DEFAULT_MODEL_MESSAGE = "workflow_bg: no default model: set PI_WORKFLOW_BG_MODEL to a model id in your own catalog, or call from a session with a model, or pin a model for the agent.";
/** Current session model as provider/id from the tool ctx.model, or undefined when unknown. */
export function sessionModelOf(ctx) {
  const m = ctx?.model;
  if (!m || typeof m !== "object") return undefined;
  const id = typeof m.id === "string" && m.id.trim() ? m.id.trim() : undefined;
  if (!id) return undefined;
  const provider = typeof m.provider === "string" && m.provider.trim() ? m.provider.trim() : undefined;
  return provider ? provider + "/" + id : id;
}
/** Resolution order: env PI_WORKFLOW_BG_MODEL, else the current session model, else fail. */
export function resolveDefaultModel(sessionModel, env = process.env) {
  const fromEnv = typeof env?.PI_WORKFLOW_BG_MODEL === "string" && env.PI_WORKFLOW_BG_MODEL.trim() ? env.PI_WORKFLOW_BG_MODEL.trim() : undefined;
  if (fromEnv) return fromEnv;
  if (typeof sessionModel === "string" && sessionModel.trim()) return sessionModel.trim();
  throw new Error(NO_DEFAULT_MODEL_MESSAGE);
}
/** A pinned model stays; an unset or sentinel model resolves to the default. */
export function resolveModel(model, sessionModel, env = process.env) {
  if (typeof model !== "string" || !model.trim() || model.trim() === DEFAULT_MODEL_SENTINEL) return resolveDefaultModel(sessionModel, env);
  return model;
}
/** Resolve every sentinel model in a flavor context; a non-sentinel model stays. */
export function resolveFlavorModels(flavorCtx, sessionModel, env = process.env) {
  if (!flavorCtx || flavorCtx.error || !flavorCtx.models) return flavorCtx;
  const models = {};
  for (const [step, entry] of Object.entries(flavorCtx.models)) models[step] = { ...entry, model: resolveModel(entry.model, sessionModel, env) };
  return { ...flavorCtx, models };
}

// --- The flavor table (<agentDir>/workflows/flavors.json) ---------------------------------
// { defaultFlavor, approvalFlavors: [flavor...], tiers: { role: { tier: {model, effort?} } },
//   steps: { step: role }, flavors: { flavor: { step: tier } } }
// The shipped file is a template: every tier model is DEFAULT_MODEL_SENTINEL until the user
// fills in their own. `effort` is optional: absent = the engine default.

/** The refusal when the user declines (or cannot be asked to approve) a run. Nothing is started. */
export const APPROVAL_REFUSAL = "workflow_bg: the run was not approved, so nothing was started.";
/** The tier an override may name that needs approval (as approval flavors do). */
export const APPROVAL_TIER = "top";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const names = (o) => Object.keys(o).sort().join(", ");

/** Read and validate the table; throws one clear message naming the first problem. */
export function loadFlavors(path) {
  let table;
  try {
    table = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    throw new Error(`cannot read flavors table ${path}: ${err instanceof Error ? err.message : err}`);
  }
  validateFlavors(table, path);
  return table;
}

export function validateFlavors(table, where = "flavors.json") {
  const bad = (msg) => { throw new Error(`${where}: ${msg}`); };
  if (!isObj(table)) bad("must be a JSON object");
  const { tiers, steps, flavors, defaultFlavor, approvalFlavors } = table;
  if (!isObj(tiers)) bad("`tiers` must be an object of role -> tier -> {model, effort?}");
  if (!isObj(steps)) bad("`steps` must be an object of step -> role");
  if (!isObj(flavors) || !Object.keys(flavors).length) bad("`flavors` must be a non-empty object of flavor -> step -> tier");
  for (const [role, byTier] of Object.entries(tiers)) {
    if (!isObj(byTier)) bad(`tiers.${role} must be an object of tier -> {model, effort?}`);
    for (const [tier, entry] of Object.entries(byTier)) {
      if (!isObj(entry) || typeof entry.model !== "string" || !entry.model.trim()) bad(`tiers.${role}.${tier}.model must be a model id or ${DEFAULT_MODEL_SENTINEL}`);
      if (entry.effort !== undefined && (typeof entry.effort !== "string" || !entry.effort.trim())) bad(`tiers.${role}.${tier}.effort must be a non-empty string when set`);
    }
  }
  for (const [step, role] of Object.entries(steps)) {
    if (typeof role !== "string" || !isObj(tiers[role])) bad(`steps.${step} names role "${role}", which has no tiers`);
  }
  for (const [flavor, map] of Object.entries(flavors)) {
    if (!isObj(map)) bad(`flavors.${flavor} must be an object of step -> tier`);
    for (const step of Object.keys(steps)) {
      const tier = map[step];
      if (typeof tier !== "string") bad(`flavors.${flavor} has no tier for step "${step}"`);
      if (!isObj(tiers[steps[step]][tier])) bad(`flavors.${flavor}.${step} names tier "${tier}", which role "${steps[step]}" does not have (has: ${names(tiers[steps[step]])})`);
    }
    for (const step of Object.keys(map)) if (!(step in steps)) bad(`flavors.${flavor} names unknown step "${step}" (steps: ${names(steps)})`);
  }
  if (typeof defaultFlavor !== "string" || !(defaultFlavor in flavors)) bad(`defaultFlavor must name a flavor (flavors: ${names(flavors)})`);
  if (approvalFlavors !== undefined && (!Array.isArray(approvalFlavors) || approvalFlavors.some((f) => typeof f !== "string" || !(f in flavors)))) bad(`approvalFlavors must list flavor names (flavors: ${names(flavors)})`);
}

/**
 * Resolve every step for one launch: {flavor, steps: {step: {model, effort?}}, needsApproval}.
 * `flavor` defaults to the table's defaultFlavor. `models` overrides per step: a tier name, or
 * {tier?, model?, effort?} (tier first, then model/effort on top). Approval is needed for an
 * approval flavor, or when an override picks the APPROVAL_TIER. Models may still be the sentinel:
 * the engine resolves those (resolveFlavorModels) when it knows the session model.
 */
export function resolveSteps(table, { flavor, models } = {}) {
  const name = flavor === undefined ? table.defaultFlavor : flavor;
  if (typeof name !== "string" || !(name in table.flavors)) throw new Error(`unknown flavor "${name}" (flavors: ${names(table.flavors)})`);
  if (models !== undefined && !isObj(models)) throw new Error("`models` must be an object of step -> tier name or {tier?, model?, effort?}");
  let needsApproval = (table.approvalFlavors ?? []).includes(name);
  const steps = {};
  for (const [step, role] of Object.entries(table.steps)) {
    const o = models?.[step];
    const tier = typeof o === "string" ? o : isObj(o) && o.tier !== undefined ? o.tier : table.flavors[name][step];
    const base = table.tiers[role][tier];
    if (!isObj(base)) throw new Error(`models.${step}: role "${role}" has no tier "${tier}" (has: ${names(table.tiers[role])})`);
    if (o !== undefined && o !== null && tier === APPROVAL_TIER && (typeof o === "string" || o.tier !== undefined)) needsApproval = true;
    const entry = { model: base.model, ...(base.effort !== undefined ? { effort: base.effort } : {}) };
    if (isObj(o)) {
      for (const k of Object.keys(o)) if (!["tier", "model", "effort"].includes(k)) throw new Error(`models.${step}: unknown key "${k}" (tier, model, effort)`);
      if (o.model !== undefined) entry.model = String(o.model);
      if (o.effort !== undefined) entry.effort = String(o.effort);
    } else if (o !== undefined && typeof o !== "string") throw new Error(`models.${step} must be a tier name or {tier?, model?, effort?}`);
    steps[step] = entry;
  }
  for (const step of Object.keys(models ?? {})) if (!(step in table.steps)) throw new Error(`models names unknown step "${step}" (steps: ${names(table.steps)})`);
  return { flavor: name, steps, needsApproval };
}

/** What the approval gate does: run, ask the user in a dialog, or refuse (no dialog UI). */
export function approvalDecision(needsApproval, { hasUI, canConfirm } = {}) {
  if (!needsApproval) return { action: "run" };
  if (hasUI && canConfirm) return { action: "ask" };
  return { action: "refuse", error: "workflow_bg: this run needs human approval and no dialog is available here (a child or a headless session), so nothing was started." };
}

/**
 * The flavor globals for a script, on ONE line with no newline (roles.ts keeps the preamble to a
 * single line): flavorInfo = {flavor, models}; pick(step) = that step's {model, effort?} (throws
 * the load error, or for an unknown step); runKey(name) = the run-owned session key.
 */
export function flavorPreambleLine(runId, ctx = {}) {
  const info = { flavor: ctx.flavor ?? null, models: ctx.models ?? {}, ...(ctx.error ? { error: ctx.error } : {}) };
  return (
    "const flavorInfo = " + JSON.stringify(info) + ";" +
    " const pick = (step) => { if (flavorInfo.error) throw new Error(flavorInfo.error);" +
    " const m = flavorInfo.models[step]; if (!m) throw new Error(\"unknown flavor step \\\"\" + step + \"\\\"; steps: \" + Object.keys(flavorInfo.models).join(\", \"));" +
    " return m.effort === undefined ? { model: m.model } : { model: m.model, effort: m.effort }; };" +
    " const runKey = (name) => \"r\" + " + JSON.stringify(String(runId)) + " + \"-\" + name;"
  );
}
