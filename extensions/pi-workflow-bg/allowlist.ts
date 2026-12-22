// pi-workflow-bg allowlist: resolves children.json entries to absolute child extension files.
//
// children.json lives at <agentDir>/workflows/children.json (falling back to the bundled
// children.json beside this module) and is read fresh on every call, so edits apply
// without /reload. Entries are relative to the agent dir (PI_CODING_AGENT_DIR or
// ~/.pi/agent); absolute paths are allowed too. Package entries (packages/...)
// resolve to their entry files through their package.json `pi.extensions` manifest.
//
// An entry that can't be resolved (e.g. an uninstalled package) is SKIPPED and reported in
// `skipped`, so one stale entry never blocks all delegation; the caller surfaces the warning.
//
// Package skills load under --no-extensions, so skills-only packages contribute nothing
// and no --skill flags are needed; `skills` stays empty. If a future probe shows
// otherwise, resolve pi.skills here and pass them via --skill.
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

// Under pi's loader import.meta.dir is "/data:text", so module-relative files must go
// through fileURLToPath(new URL(...)).
const HERE = dirname(fileURLToPath(new URL("./allowlist.ts", import.meta.url)));

export const agentDir = () => process.env.PI_CODING_AGENT_DIR?.trim() || join(homedir(), ".pi", "agent");

export interface ChildResources { extensions: string[]; skills: string[]; skipped: string[] }

/** A directory entry means <dir>/index.ts plus each <sub>/index.ts and each *.ts in it. */
function resolveDir(dir: string): string[] {
  const out: string[] = [];
  const direct = join(dir, "index.ts");
  if (existsSync(direct)) out.push(direct);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names.sort()) {
    if (name === "index.ts") continue;
    const p = join(dir, name);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      const sub = join(p, "index.ts");
      if (existsSync(sub)) out.push(sub);
    } else if (st.isFile() && name.endsWith(".ts")) {
      out.push(p);
    }
  }
  return out;
}

/** Resolve one package.json `pi.extensions` manifest entry relative to the package root. */
function resolveManifestEntry(root: string, entry: string, problems: string[]): string[] {
  const target = resolve(root, entry);
  if (existsSync(target) && statSync(target).isFile()) return [target];
  if (existsSync(target) && statSync(target).isDirectory()) {
    const files = resolveDir(target);
    if (files.length > 0) return files;
    problems.push(`manifest entry "${entry}" is an empty directory: ${target}`);
    return [];
  }
  problems.push(`manifest entry "${entry}" does not exist under ${root}`);
  return [];
}

/** Resolve a package directory: through its `pi.extensions` manifest, or as a plain dir. */
function resolvePackageDir(pkgDir: string, entry: string, problems: string[]): string[] {
  const manifest = join(pkgDir, "package.json");
  if (existsSync(manifest)) {
    let pi: any;
    try {
      pi = JSON.parse(readFileSync(manifest, "utf8")).pi;
    } catch (err) {
      problems.push(`${entry}: cannot parse ${manifest}: ${(err as Error).message}`);
      return [];
    }
    if (Array.isArray(pi?.extensions) && pi.extensions.length > 0) {
      return pi.extensions.flatMap((e: unknown) =>
        typeof e === "string" ? resolveManifestEntry(pkgDir, e, problems) : (problems.push(`${entry}: ignoring non-string manifest entry ${JSON.stringify(e)}`), []));
    }
    if (Array.isArray(pi?.skills)) return []; // skills-only package: loads under --no-extensions, nothing to pass
    problems.push(`${entry}: ${manifest} has no pi.extensions (and no pi.skills)`);
    return [];
  }
  if (existsSync(pkgDir) && statSync(pkgDir).isDirectory()) return resolveDir(pkgDir);
  problems.push(`${entry}: no such package directory: ${pkgDir}`);
  return [];
}

// pi-workflow-bg's own package root (this file is <root>/extensions/pi-workflow-bg/allowlist.ts).
const OWN_ROOT = resolve(HERE, "..", "..");
const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * True when p lies inside the pi-workflow-bg package. A child must never load pi-workflow-bg:
 * without it a child has no workflow_bg tool, so it cannot start workflows of its own.
 * Real paths, so a symlinked install cannot slip past.
 */
export function isWorkflowBgPath(p: string, ownRoot: string = OWN_ROOT): boolean {
  const root = real(ownRoot);
  const target = real(p);
  return target === root || target.startsWith(root + sep);
}

export function childrenConfigPath(dir: string = agentDir()): string {
  const userConfig = join(dir, "workflows", "children.json");
  return existsSync(userConfig) ? userConfig : join(HERE, "children.json");
}

export function readChildrenEntries(dir: string = agentDir()): unknown[] {
  const raw = readFileSync(childrenConfigPath(dir), "utf8");
  const entries = (JSON.parse(raw) as { extensions: unknown }).extensions;
  if (!Array.isArray(entries)) throw new Error("workflow_bg: children.json must be { \"extensions\": [...] }");
  return entries;
}

export function resolveChildResources(dir: string = agentDir(), entries: unknown[] = readChildrenEntries(dir), ownRoot: string = OWN_ROOT): ChildResources {
  const problems: string[] = [];
  const extensions: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string" || !entry.trim()) {
      problems.push(`ignoring non-string entry ${JSON.stringify(entry)}`);
      continue;
    }
    const e = entry.trim();
    if (e.startsWith("/")) {
      if (existsSync(e) && statSync(e).isFile()) extensions.push(e);
      else if (existsSync(e) && statSync(e).isDirectory()) extensions.push(...resolveDir(e));
      else problems.push(`"${e}": no such file or directory`);
      continue;
    }
    const target = join(dir, e);
    if (existsSync(target) && statSync(target).isFile()) {
      extensions.push(target);
      continue;
    }
    if (existsSync(target) && statSync(target).isDirectory()) {
      extensions.push(...resolvePackageDir(target, e, problems));
      continue;
    }
    problems.push(`"${e}": no such file or directory under ${dir}`);
  }
  const allowed: string[] = [];
  for (const ext of new Set(extensions)) {
    if (isWorkflowBgPath(ext, ownRoot)) problems.push(`"${ext}": pi-workflow-bg never loads in a workflow child (dropped)`);
    else allowed.push(ext);
  }
  return { extensions: allowed, skills: [], skipped: problems };
}
