// pi-workflow-bg roles: typed agents for workflow children.
//
// Role files live in <agentDir>/subagents/*.md (front matter + body, like skills) and are read
// fresh on every call, so edits apply without /reload. The main agent sees only name +
// description (the catalog); a child's system prompt, tools, extensions and model/effort
// defaults travel to the child via the preamble envelope (see withRolesPreamble) and the
// ChildRunner (see runner.ts).
import { readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { flavorPreambleLine } from "./flavors.mjs";

export interface Role {
  name: string;
  description: string;
  model?: string;
  effort?: string;
  tools?: string[];
  extensions?: string[];
  body: string;
  file: string;
}

/** Pi's thinking levels (pi --thinking; mirrored by the runtime's WORKFLOW_EFFORT_LEVELS). */
export const ROLE_EFFORT_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** Envelope prefix smuggled at the head of a role call's prompt (closed by a second NUL). */
export const ENVELOPE_PREFIX = "\u0000wfbg";

const NAME_RE = /^[a-z0-9-]+$/;

function optString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  const s = String(value).trim();
  return s ? s : undefined;
}

/** A comma-separated front-matter scalar (or, leniently, a YAML list); absent/blank means unset. */
function optStringList(value: unknown, key: string): { list?: string[]; error?: string } {
  if (value === null || value === undefined) return {};
  // Strings only: role files use comma-separated strings; YAML lists are not accepted.
  if (typeof value !== "string") return { error: `invalid ${key} (must be a comma-separated string)` };
  const list = value.split(",").map((x) => x.trim()).filter(Boolean);
  return list.length > 0 ? { list } : {};
}

/** Extensions expand ~ and resolve relative paths against the agent dir. */
export function resolveRoleExtension(raw: string, agentDir: string): string {
  const p = raw.trim();
  if (p === "~") return homedir();
  if (p.startsWith("~/")) return join(homedir(), p.slice(2));
  if (p.startsWith("/")) return p;
  return join(agentDir, p);
}

function parseRole(fileName: string, content: string, agentDir: string): Role | string {
  const want = basename(fileName, ".md");
  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    const parsed = parseFrontmatter<Record<string, unknown>>(content);
    frontmatter = parsed.frontmatter ?? {};
    body = parsed.body;
  } catch (err) {
    return `invalid front matter: ${(err as Error).message}`;
  }
  const name = optString(frontmatter.name);
  if (!name) return `missing name (must be "${want}" to match the file name)`;
  if (!NAME_RE.test(name)) return `invalid name "${name}" (lowercase letters, digits, hyphens only)`;
  if (name !== want) return `name "${name}" does not match the file name "${fileName}"`;
  const description = optString(frontmatter.description);
  if (!description) return "missing or empty description";
  let model: string | undefined;
  if (frontmatter.model !== undefined) {
    model = optString(frontmatter.model);
    if (!model) return "invalid model (must be a non-empty string)";
  }
  let effort: string | undefined;
  if (frontmatter.effort !== undefined) {
    effort = optString(frontmatter.effort);
    if (!effort || !(ROLE_EFFORT_LEVELS as readonly string[]).includes(effort)) {
      return `invalid effort ${JSON.stringify(frontmatter.effort)} (one of: ${ROLE_EFFORT_LEVELS.join(", ")})`;
    }
  }
  const tools = optStringList(frontmatter.tools, "tools");
  if (tools.error) return tools.error;
  const extensions = optStringList(frontmatter.extensions, "extensions");
  if (extensions.error) return extensions.error;
  // Unknown front-matter keys are ignored.
  return {
    name,
    description,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(tools.list ? { tools: tools.list } : {}),
    ...(extensions.list ? { extensions: extensions.list.map((e) => resolveRoleExtension(e, agentDir)) } : {}),
    body: (body ?? "").trim(),
    file: join(agentDir, "subagents", fileName),
  };
}

/** Read <dir>/subagents/*.md fresh. Invalid files land in errors (as `file: reason`) and NOT in roles. */
export function loadRoles(dir: string): { roles: Map<string, Role>; errors: string[] } {
  const roles = new Map<string, Role>();
  const errors: string[] = [];
  let entries;
  try {
    entries = readdirSync(join(dir, "subagents"), { withFileTypes: true });
  } catch {
    return { roles, errors }; // no subagents dir: no roles, no errors
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!entry.name.endsWith(".md")) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    let content: string;
    try {
      content = readFileSync(join(dir, "subagents", entry.name), "utf8");
    } catch (err) {
      errors.push(`${entry.name}: cannot read: ${(err as Error).message}`);
      continue;
    }
    const role = parseRole(entry.name, content, dir);
    if (typeof role === "string") errors.push(`${entry.name}: ${role}`);
    else roles.set(role.name, role);
  }
  return { roles, errors };
}

/** The catalog section for the main agent's prompt: names + descriptions only, never bodies. */
export function buildRolesCatalog(roles: Map<string, Role>, errors: string[]): string | undefined {
  if (roles.size === 0 && errors.length === 0) return undefined;
  const lines = ["", "", "## Workflow roles", "Call `agent(prompt, { role })` in a script with one of these roles:"];
  for (const [name, role] of [...roles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    lines.push(`- ${name}: ${role.description.replace(/\s+/g, " ").trim()}`);
  }
  if (errors.length > 0) lines.push(`(ignored role files: ${errors.join("; ")})`);
  return lines.join("\n");
}

/** Resolved flavor data for the preamble: the resolved map, or the load error (then `pick` throws it). */
export interface FlavorContext {
  flavor?: string;
  models?: Record<string, { model: string; effort: string }>;
  error?: string;
}

/**
 * Rebuild a validated script with the role preamble: ONE extra line after meta, so user line
 * numbers shift by only one. The preamble shadows `agent` inside the script body: it takes
 * `role` and `sessionKey` out of opts, applies the role's model/effort defaults, validates the
 * sessionKey against /^[A-Za-z0-9._-]{1,64}$/, and prefixes the prompt with the envelope the
 * ChildRunner strips. Without either the call passes through untouched.
 *
 * With `flavor` it also defines the flavor globals on the SAME line (flavors.mjs builds them,
 * newline-free): `pick(step)` looks up the launch-resolved {model, effort} map,
 * `runKey(name)` builds the run-owned session key "r<runId>-<name>", and `flavorInfo` holds
 * {flavor, models}. Scripts that use none of them are unaffected.
 */
export function withRolesPreamble(
  script: string,
  parseWorkflowScript: (script: string) => { meta: { name: string }; body: string },
  roles: Map<string, Role>,
  flavor?: { runId: string; ctx: FlavorContext },
): string {
  const { meta, body } = parseWorkflowScript(script);
  const slim: Record<string, { model?: string; effort?: string }> = {};
  for (const [name, role] of [...roles.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    slim[name] = { ...(role.model !== undefined ? { model: role.model } : {}), ...(role.effort !== undefined ? { effort: role.effort } : {}) };
  }
  const preambleBase =
    "const agent = ((orig, roles) => (prompt, opts = {}) => { if (opts === null || typeof opts !== \"object\") return orig(prompt, opts);" +
    " const { role, sessionKey, ...rest } = opts; if (role == null && sessionKey == null) return orig(prompt, opts);" +
    " if (sessionKey != null && (typeof sessionKey !== \"string\" || !/^[A-Za-z0-9._-]{1,64}$/.test(sessionKey))) throw new Error(\"invalid sessionKey \\\"\" + sessionKey + \"\\\"\");" +
    " if (role != null && !Object.prototype.hasOwnProperty.call(roles, role)) throw new Error(\"unknown role \\\"\" + role + \"\\\"; available roles: \" + (Object.keys(roles).join(\", \") || \"(none)\"));" +
    " const known = role == null ? {} : roles[role]; if (rest.model === undefined && known.model !== undefined) rest.model = known.model;" +
    " if (rest.effort === undefined && known.effort !== undefined) rest.effort = known.effort;" +
    " const env = {}; if (role != null) env.role = role; if (sessionKey != null) env.sessionKey = sessionKey;" +
    " return orig(\"\\0wfbg\" + JSON.stringify(env) + \"\\0\" + prompt, rest); })(globalThis.agent, " + JSON.stringify(slim) + ");";
  // The flavor globals join the same line: the preamble stays ONE line after meta.
  // (A second const, not += onto the first: reassigning a const binding throws
  // "Attempted to assign to readonly property" and broke every launch once.)
  const preamble = flavor ? preambleBase + " " + flavorPreambleLine(flavor.runId, flavor.ctx) : preambleBase;
  return `export const meta = ${JSON.stringify(meta)};\n${preamble}\n${body}`;
}
