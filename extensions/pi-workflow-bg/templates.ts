// pi-workflow-bg templates: named workflow scripts for workflow children.
//
// Template files live in <agentDir>/workflows/*.js and are read fresh on every call, so edits apply without
// /reload. The main agent sees only name + description + args (the catalog); never bodies.
// Invocation: workflow_bg({ template: "<name>", args: {...} }) runs the template's script
// with args as the script's `args` global, on the same engine path as ad-hoc scripts.
import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { parseWorkflowScript } from "./runtime/workflow.ts";
import { isPlainObject } from "./engine.ts";
import { extractFlow } from "./template-detail.mjs";

export type TemplateArgType = "string" | "number" | "boolean" | "object" | "array";

export interface TemplateArg {
  description: string;
  required?: boolean;
  type?: TemplateArgType;
}

export interface Template {
  name: string;
  description: string;
  args?: Record<string, TemplateArg>;
  file: string;
  script: string;
  flow?: string;
}

const NAME_RE = /^[a-z0-9-]+$/;

/** Plain-object test that works across realms (mirrors engine.ts). */

function parseTemplate(
  fileName: string,
  script: string,
  parseWorkflowScript: (script: string) => { meta: { name: string; description: string; args?: unknown } },
): Template | string {
  const want = basename(fileName, ".js");
  let meta: { name: string; description: string; args?: unknown };
  try {
    meta = parseWorkflowScript(script).meta;
  } catch (err) {
    return `invalid workflow script: ${(err as Error).message}`;
  }
  if (typeof meta.name !== "string" || !meta.name) return "meta.name must be a non-empty string";
  if (!NAME_RE.test(meta.name)) return `invalid meta.name "${meta.name}" (lowercase letters, digits, hyphens only)`;
  if (meta.name !== want) return `meta.name "${meta.name}" does not match the file name "${fileName}"`;
  if (typeof meta.description !== "string" || !meta.description.trim()) return "missing or empty meta.description";
  let args: Record<string, TemplateArg> | undefined;
  if (meta.args !== undefined) {
    if (!isPlainObject(meta.args)) return "meta.args must be an object of string descriptions or { description, required?, type? } entries";
    args = {};
    for (const [k, v] of Object.entries(meta.args)) {
      if (typeof v === "string") {
        if (!v.trim()) return `meta.args["${k}"] must be a non-empty string description`;
        args[k] = { description: v.trim() }; // legacy form: optional, unvalidated
      } else if (isPlainObject(v)) {
        const entry = v as Record<string, unknown>;
        if (typeof entry.description !== "string" || !entry.description.trim()) {
          return `meta.args["${k}"].description must be a non-empty string`;
        }
        if (entry.required !== undefined && typeof entry.required !== "boolean") {
          return `meta.args["${k}"].required must be a boolean`;
        }
        const types = ["string", "number", "boolean", "object", "array"];
        if (entry.type !== undefined && (typeof entry.type !== "string" || !types.includes(entry.type))) {
          return `meta.args["${k}"].type must be one of: string, number, boolean, object, array`;
        }
        args[k] = {
          description: (entry.description as string).trim(),
          ...(typeof entry.required === "boolean" ? { required: entry.required } : {}),
          ...(typeof entry.type === "string" ? { type: entry.type as TemplateArgType } : {}),
        };
      } else {
        return `meta.args["${k}"] must be a string description or { description, required?, type? }`;
      }
    }
  }
  const flow = extractFlow(script);
  return { name: meta.name, description: meta.description.trim(), ...(args ? { args } : {}), file: "", script, ...(flow !== undefined ? { flow } : {}) };
}

/** Read <dir>/workflows/*.js fresh. Invalid files land in errors (as `file: reason`) and NOT in templates. */
export async function loadTemplates(dir: string): Promise<{ templates: Map<string, Template>; errors: string[] }> {
  const templates = new Map<string, Template>();
  const errors: string[] = [];
  let entries;
  try {
    entries = readdirSync(join(dir, "workflows"), { withFileTypes: true });
  } catch {
    return { templates, errors }; // no workflows dir: no templates, no errors
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.name.endsWith(".js")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    let script: string;
    try {
      script = readFileSync(join(dir, "workflows", entry.name), "utf8");
    } catch (err) {
      errors.push(`${entry.name}: cannot read: ${(err as Error).message}`);
      continue;
    }
    const template = parseTemplate(entry.name, script, parseWorkflowScript);
    if (typeof template === "string") errors.push(`${entry.name}: ${template}`);
    else templates.set(template.name, { ...template, file: join(dir, "workflows", entry.name) });
  }
  return { templates, errors };
}

/** Look up one template by name, throwing the contract error for unknown names. */
export function resolveTemplate(templates: Map<string, Template>, name: string): Template {
  const found = templates.get(name);
  if (found) return found;
  const available = [...templates.keys()].sort().join(", ") || "(none)";
  throw new Error(`unknown template "${name}"; available templates: ${available}`);
}

/** Valid-args summary for errors: file order, required marked with * (mirrors the catalog). */
export function templateArgsSummary(template: Template): string {
  if (!template.args) return "(none)";
  const names = Object.keys(template.args);
  if (names.length === 0) return "(none)";
  return names.map((k) => (template.args![k].required ? `${k}*` : k)).join(", ");
}

function templateArgTypeOk(type: TemplateArgType, value: unknown): boolean {
  switch (type) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number";
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
  }
}

/** Call-time arg validation (before startRun): unknown key / missing required / wrong type fails fast. */
export function validateTemplateArgs(template: Template, args: unknown): void {
  if (template.args === undefined) return; // no declared args: accept anything
  const valid = templateArgsSummary(template);
  const where = `workflow_bg: template "${template.name}"`;
  if (args === undefined) {
    const missing = Object.entries(template.args).filter(([, v]) => v.required).map(([k]) => k);
    if (missing.length > 0) throw new Error(`${where}: missing required arg(s) ${missing.join(", ")}; valid args: ${valid}`);
    return;
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    throw new Error(`${where}: args must be an object; valid args: ${valid}`);
  }
  const obj = args as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !Object.prototype.hasOwnProperty.call(template.args!, k)).sort();
  if (unknown.length > 0) {
    throw new Error(`${where}: unknown arg(s) ${unknown.join(", ")}; valid args: ${valid}`);
  }
  const missing = Object.entries(template.args)
    .filter(([k, v]) => {
      if (!v.required) return false;
      const value = obj[k];
      if (value === undefined || value === null) return true;
      return typeof value === "string" && !value.trim();
    })
    .map(([k]) => k);
  if (missing.length > 0) throw new Error(`${where}: missing required arg(s) ${missing.join(", ")}; valid args: ${valid}`);
  for (const [k, v] of Object.entries(template.args)) {
    const value = obj[k];
    if (value === undefined || value === null || v.type === undefined) continue;
    if (!templateArgTypeOk(v.type, value)) {
      throw new Error(`${where}: arg "${k}" must be ${v.type}; valid args: ${valid}`);
    }
  }
}

/** The catalog section for the main agent's prompt: names + descriptions + args + file location, never bodies. */
export function buildTemplatesCatalog(templates: Map<string, Template>, errors: string[]): string | undefined {
  if (templates.size === 0 && errors.length === 0) return undefined;
  const lines = ["", "", "## Workflow templates", "Call `workflow_bg({ template, args })` with one of these templates (required args end with *; read the file for the full contract):"];
  for (const [name, template] of [...templates.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const argList = template.args
      ? Object.entries(template.args).map(([k, v]) => `${k}${v.required ? "*" : ""}: ${v.description.replace(/\s+/g, " ").trim()}`).join(", ")
      : "";
    lines.push(`- ${name}${argList ? `(${argList})` : ""}: ${template.description.replace(/\s+/g, " ").trim()} (${template.file})`);
  }
  if (errors.length > 0) lines.push(`(ignored template files: ${errors.join("; ")})`);
  return lines.join("\n");
}

/** The /wfbg template-list report: one table row per template (name, one-line description, args with required marked *, file). */
export function buildTemplatesList(templates: Map<string, Template>, errors: string[]): string {
  const lines = ["### Workflow templates", ""];
  if (templates.size === 0) {
    lines.push("No workflow templates installed.");
  } else {
    lines.push("| Template | Description | Args | File |", "|---|---|---|---|");
    for (const [name, template] of [...templates.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      const desc = template.description.replace(/\s+/g, " ").trim().replace(/\|/g, "\\|");
      const entries = template.args ? Object.entries(template.args) : [];
      const argList = entries.length === 0
        ? "(none)"
        : entries.map(([k, v]) => `${k}${v.required ? "*" : ""}: ${v.description.replace(/\s+/g, " ").trim()}`).join(", ").replace(/\|/g, "\\|");
      lines.push(`| ${name} | ${desc} | ${argList} | ${template.file.replace(/\|/g, "\\|")} |`);
    }
  }
  if (errors.length > 0) lines.push("", `(ignored template files: ${errors.join("; ")})`);
  return lines.join("\n");
}
