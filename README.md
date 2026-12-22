# pi-workflow-bg

A background workflow engine for the Pi coding agent. It runs multi-step child-agent workflows out of process while you keep working, and brings each result back to the main session as a follow-up message.

## What it does

`pi-workflow-bg` lets you hand longer, multi-step agent work to background workflows and keep using your Pi session. You start a workflow, keep working, and get the result back as a follow-up message.

- **Start workflows in three shapes:** a single `agent`, a named `template`, or a JavaScript `script` / `script_file`. `workflow_bg` returns a run id immediately.
- **Control and inspect runs with four tools:**
  - **`workflow_bg`** starts a workflow run in one of the three shapes.
  - **`workflow_bg_status`** shows all runs (or one run by id): state, phase, per-agent status, recent logs, token usage and context usage.
  - **`workflow_bg_checkin`** changes the periodic check-in interval of a running workflow.
  - **`workflow_bg_cancel`** cancels a run and kills its child agents.
- **Watch progress live:** a progress panel above the editor shows each visible run and its agents while runs are active. The `/wfbg` command toggles the panel between expanded and compact.
- **Get results back:** background runs deliver their result as a follow-up message; `wait: true` waits in the same call for a bounded time. Every finished run also writes a full JSON record to `~/.cache/pi-workflow-bg/<runId>.json`.
- **Runs survive session changes:** the run engine lives in process-wide state, so runs survive `/reload` and session switches (`/new`, `/resume`, `/fork`). Quitting Pi cancels running workflows. Up to 8 runs can be active at once by default; set `PI_WORKFLOW_BG_MAX_RUNS` to change the cap.
- **Bundled delegation skill:** the `pi-workflow-bg` skill covers when to delegate, choosing a shape, writing briefs, worktrees, deadline handling and verifying results.

## Install

```sh
pi install git:github.com/FreemanX/pi-workflow-bg
```

The `pi` manifest registers the extension at `./extensions/pi-workflow-bg/index.ts`. The `pi-workflow-bg` skill is discovered by the extension (`extensions/pi-workflow-bg/skill/pi-workflow-bg/SKILL.md`). This is a Pi package: other agent harnesses do not load Pi extensions or this skill, and there is no separate skill package to install.

## Usage

![Real Pi TUI session showing two completed workflow_bg runs, research_fanout and dev_check, each with two agents in the progress panel](docs/screenshot.png)

A real Pi TUI session running two background `workflow_bg` script runs at once (`research_fanout` and `dev_check`), each with two parallel agents. The follow-up results and the live progress panel show both runs completed with two agents each.

### `workflow_bg` tool

Pass exactly one shape: `agent`, `template`, or `script` / `script_file`.

| Parameter | Type | Meaning |
|---|---|---|
| `agent` | object | Single-agent call: `{ prompt, role?, model?, effort?, sessionKey?, label?, timeoutSeconds? }`. Unknown keys are rejected. |
| `template` | string | Template name from the Workflow templates catalog. Templates are loaded from `<agentDir>/workflows/*.js`. |
| `args` | any | Arguments passed to the template or script as its `args` global. |
| `script` | string | Inline workflow script source. |
| `script_file` | string | Path to a file containing the workflow script. |
| `wait` | boolean | Wait in the same call for at most `checkin_seconds` (default 120 s). Default `false`. |
| `checkin_seconds` | integer | Periodic check-in interval (integer seconds, 30 to 3000). Required for background runs; with `wait: true` it is the maximum wait. |
| `notify` | `"run"` \| `"agent"` \| string[] | When to wake the caller: once at the end (`"run"`, default), on every agent finish (`"agent"`), or only for agent labels matching the list (`*` wildcards). Ignored for the `agent` shape. |
| `cwd` | string | Working directory shared by all agents in the run. Defaults to the session cwd. |
| `concurrency` | number | Agents run in parallel inside the script, 1 to 16 (default 4). |
| `model` | string | Default provider-qualified model for agents that pin none. |
| `effort` | string | Default thinking level for agents that do not set one. |
| `timeoutSeconds` | number | Per-agent wall-clock limit for this run. |
| `on_agent_failure` | `"stop"` \| `"continue"` | Agent failure policy. Default `"stop"`. |

`sessionKey` is not a top-level option: put it in `agent: { prompt, sessionKey }` or in a script's `agent()` options. Keys match `A-Z a-z 0-9 . _ -`, up to 64 characters. Calling again with the same key continues the conversation; one key can be in use by one call at a time.

Example calls:

```js
workflow_bg({
  agent: { role: "code-search", prompt: "Find where the run engine is loaded", label: "search" },
  cwd: "/repo",
  checkin_seconds: 300,
});

workflow_bg({
  template: "dev-quick",
  args: { task: "Implement the fix and add tests" },
  cwd: "/repo-wt",
  checkin_seconds: 600,
});

workflow_bg({
  agent: { prompt: "Inspect the flaky test and report the cause" },
  wait: true,
  checkin_seconds: 600,
});
```

### Other tools

| Tool | Parameters | What it does |
|---|---|---|
| `workflow_bg_status` | `{ runId? }` | Lists all runs, or describes one run. Omit `runId` to list all. |
| `workflow_bg_checkin` | `{ runId, seconds }` | Changes the check-in interval for a running run (integer seconds, 30 to 3000; the new interval repeats for every later check-in). |
| `workflow_bg_cancel` | `{ runId }` | Cancels a running run and kills its child agents. |

### Commands

| Command | What it does |
|---|---|
| `/wfbg` | Toggles the progress panel between expanded and compact. |
| `/wfbg template-list [name]` | Lists installed workflow templates and their args, or shows one template's details and flowchart. |
| `/wfbg-templates [name]` | Same as `/wfbg template-list`. |
| `/wfbg-template [name]` | Shows one template's details and flowchart, or lists all templates when `name` is omitted (same as `/wfbg-templates [name]`). |
| `/wfbg-usage` | Shows token usage of this session's background workflows, per run and in total (child usage is also recorded into Pi's session usage totals via `pi.appendUsage`). |

### Shapes and modes

- **Background (default):** returns at once; the result arrives later as a follow-up. Background runs require `checkin_seconds` (integer, 30 to 3000). Every interval, a check-in follow-up shows progress and offers cancel or change.
- **`wait: true`:** blocks in the same tool call for at most `checkin_seconds` (default 120 s). If the run is still going, the call returns a "Still running..." message and the run continues in the background with the same interval. `wait` supports only `notify: "run"`.
- **Failure handling:** `on_agent_failure: "stop"` (default) aborts the run on the first agent failure and reports the completed outputs. `"continue"` passes `null` for a failed agent and sends an agent-failed notice.

### Scripts

A script is plain top-level JavaScript with exactly one export, `meta`:

```js
export const meta = { name: "review_pair", description: "Two reviewers then a summary" };
const parts = await parallel([
  () => agent("Review the diff for bugs", { role: "reviewer", label: "bugs" }),
  () => agent("Review the diff for tests", { role: "tester", label: "tests" }),
]);
return { parts };
```

- `meta` requires `name` and `description`; optional `whenToUse` and `phases: [{ title }]`. Template files under `<agentDir>/workflows/*.js` require `meta.name` to use lowercase letters, digits, and hyphens (`^[a-z0-9-]+$`), matching the file name without `.js`.
- Globals: `agent(prompt, { label, role, sessionKey, model, effort, schema, timeoutSeconds, phase })`, `parallel([() => agent(...)])` (pass functions, not promises), `pipeline(items, ...stages)`, `phase(title)`, `log(msg)`, `args`, `cwd`, `pick(step)`, `runKey(name)`, `flavorInfo`, `console`, `budget`, and `process.cwd()`.
- An agent call resolves to its final text, or to a parsed object when `schema` (a JSON Schema) is given.
- Imports, `require`, `fs`, `Date.now`, `new Date`, `Math.random` and `performance` are unavailable. Runs are deterministic.
- `pick(step)` looks up the resolved `{ model, effort? }` entry from `<agentDir>/workflows/flavors.json` (and throws if `flavors.json` is missing or invalid). `runKey(name)` returns a run-scoped session key (`r<runId>-<name>`) that is cleaned up automatically when the run ends.

The bundled skill explains the shapes, briefs, worktrees and recipes in more depth.

### Skill

`extensions/pi-workflow-bg/skill/pi-workflow-bg/SKILL.md` is registered by the extension. It covers when to delegate, choosing between `agent`, template and script, writing briefs, worktrees, deadline handling and verifying results. References:

- `references/recipes.md` - step-by-step calls for implement-with-review, quick changes, plan-then-build, parallel features, research fan-out, background helpers, follow-up rounds and batch edits.
- `references/scripts.md` - the script format, globals and patterns.
- `references/troubleshooting.md` - error messages and fixes.

Workflow children never load this extension or the skill (`PI_CHILD_AGENT=1` plus the allowlist filter in `allowlist.ts`), so children cannot delegate.

### Example workflows

Two example template scripts live in `workflows/`. They are examples to install, not auto-loaded templates: copy the ones you want into `<agentDir>/workflows/` (the same directory as `flavors.json`), and install any roles they reference under `<agentDir>/subagents/`. Without those roles, edit the `role` options in the copied script to roles you have installed.

#### Fan-out research (`parallel-research`)

`workflows/parallel-research.js` asks one research agent per question in parallel, then a synthesis agent combines the parts into one answer with sources. Research is read-only, so the run may share your cwd. Each research agent defaults to the `code-search` role unless its item sets `role`; `synthesisRole` optionally sets the synthesis role.

![parallel-research flowchart](docs/parallel-research-flow.svg)

Args: `questions*` (non-empty array of `{ role?, question }` or strings) and optional `synthesisRole`. Returns `{ answer, sources, parts }`.

```js
workflow_bg({
  template: "parallel-research",
  args: { questions: ["<question 1>", "<question 2>"] },
  checkin_seconds: 600,
});
```

#### Quick dev loop (`dev-quick`)

`workflows/dev-quick.js` implements a small change with one coder pass and a review-and-test checker, with at most one fix round. Run it in a git worktree via `cwd`, never the main checkout. It expects the `coder`, `tester`, `test-drafter` and `test-runner` roles (and their skills), and optionally uses `flavors.json` for per-step model and effort choices.

![dev-quick flowchart](docs/dev-quick-flow.svg)

Args: `task*` (brief string), optional `flavor` and `models`. Returns `{ state, rounds, change, remaining, nits, blocked_reason, coder, checker, flavor, models }`, where `state` is `approved`, `changes_remaining`, `blocked` or `agent_failed`.

```js
workflow_bg({
  template: "dev-quick",
  args: { task: "<brief>" },
  cwd: "/repo-worktree",
  checkin_seconds: 600,
});
```

## Requirements

- Pi coding agent with the Pi packages the extension imports (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox`). These are host packages, not bundled dependencies.
- The `workflow_bg*` tools stay active wherever this extension loads; they are removed only inside workflow children (`PI_CHILD_AGENT=1`). The live progress panel is TUI-only; in headless modes use `wait: true` (or RPC follow-ups) to receive results.
- A `pi` binary on `PATH`, or `PI_BIN` set to its path. Each child agent is spawned as `pi --mode rpc --no-session`.
- A default model when agents pin none: `PI_WORKFLOW_BG_MODEL`, otherwise the current session model. Without either, the launch fails with a clear message.
- No external tools are required by the engine itself. The skill recommends `git worktree` for parallel writers, but the code does not invoke `git`.

## Configuration

`agentDir` is `PI_CODING_AGENT_DIR`, or `~/.pi/agent` when unset. All configuration files are read fresh on each call, so edits apply without `/reload`.

### Flavors (`<agentDir>/workflows/flavors.json`)

`workflows/flavors.json` in this repository is a template table for model and thinking-level selection per step. Set `args.flavor` and/or `args.models` on a launch:

- `tiers`: `{ role: { tier: { model, effort? } } }`. A model may be `__WORKFLOW_BG_DEFAULT__` to use the engine default.
- `steps`: `{ step: role }` maps workflow steps to role tier sets.
- `flavors`: `{ flavor: { step: tier } }`; `defaultFlavor` names the default.
- `approvalFlavors`: flavors that need human approval. The shipped template lists `high-stakes`. A run on an approval flavor, or a `models` override that picks tier `top`, asks the user to confirm; without a dialog UI, or on decline, nothing starts.

`args.models` overrides per step with a tier name or `{ tier?, model?, effort? }`. Invalid tables or unknown flavors, steps or tiers fail the launch before any agent spawns. A script can read the resolved choice through `pick(step)`.

### Roles (`<agentDir>/subagents/*.md`)

Role files use YAML front matter plus a body. Valid names match `^[a-z0-9-]+$` and match the file name. Front-matter keys: `name`, `description` (required), optional `model`, `effort` (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`), `tools` (comma-separated), `extensions` (comma-separated; paths `~`-expanded and resolved relative to `agentDir`). The main agent sees only names and descriptions in its prompt; the body, tools, extensions and defaults are applied to the child. Invalid role files are listed in the catalog as ignored.

### Templates (`<agentDir>/workflows/*.js`)

Each template is a workflow script whose `meta.name` matches the file name and whose `meta.args` declares its arguments. Templates are listed in the main agent's prompt by name, description, args (required marked `*`) and file path. `/wfbg-templates` prints the table. This repository ships two example template scripts in `workflows/` (see [Example workflows](#example-workflows)); copy them into `<agentDir>/workflows/` to install them. Any other templates on your machine are whatever you place there.

### Child allowlist (`<agentDir>/workflows/children.json`)

Child processes start with `--no-extensions` and load only extensions listed in `children.json`. The extension reads `<agentDir>/workflows/children.json` when present (so your allowlist survives `pi update`), falling back to the bundled `extensions/pi-workflow-bg/children.json` (empty by default: `{ "extensions": [] }`).

Entries are relative to `agentDir` (or absolute) and resolve through each package's `pi.extensions` manifest. Missing entries are skipped and reported in the tool result. Paths into `pi-workflow-bg` itself are always dropped, so a child can never start workflows.

### Environment variables

| Variable | Effect |
|---|---|
| `PI_WORKFLOW_BG_MODEL` | Default model for agents that pin none. Takes precedence over the current session model. |
| `PI_WORKFLOW_BG_MAX_RUNS` | Maximum number of active workflows at once (a positive integer). Default `8`. An invalid value fails the next launch with a clear error. |
| `PI_BIN` | Path to the `pi` binary used for child agents. Default `pi`. |
| `PI_CODING_AGENT_DIR` | Agent directory holding `workflows/`, `subagents/` and `packages/`. Default `~/.pi/agent`. |
| `WFBG_CACHE_DIR` | Cache directory holding run JSON records, `sessions/`, and `locks/`. Default `~/.cache/pi-workflow-bg`. |
| `PI_CHILD_AGENT` | Set to `1` inside children; `workflow_bg` refuses to run when it is `1`. |

## Design

![pi-workflow-bg architecture](docs/architecture.svg)

Reading the diagram: blue is the main session process, green is the engine hub (process-wide state that survives `/reload`), orange is the per-run `node:vm` context, and the red dashed box is the child processes, each a separate `pi` process that streams telemetry back and can never start a workflow of its own.

The extension is split into a thin session layer, a process-wide engine, and isolated child agents.

### Layers

- **Session layer (`index.ts`, `panel.ts`)**: registers the four tools, commands, and hooks. It renders the live progress panel and delivers follow-up results into the main session. The TUI panel is the only UI-specific part; tools also work in headless and RPC modes.
- **Engine layer (`engine.ts`)**: keeps the run registry in process-wide state under a `Symbol.for` key, so active runs survive `/reload` and session switches. `startRun` validates the request, enforces the concurrent-run cap, registers the run, and hands the script to the runtime. Every finished run writes a full JSON record to `~/.cache/pi-workflow-bg/<runId>.json`.
- **Runtime (`runtime/`)**: a `node:vm` context executes workflow scripts deterministically. Only the workflow API is injected, and `Date`, `Math.random` and `performance` are replaced with throwing stubs, so scripts have no imports, `require`, `fs`, clock, or randomness. This isolates globals and enforces determinism; it is not a security boundary (Node documents `node:vm` as unsuitable for running untrusted code, and pi's Bun runtime does not give `createContext` a separate realm), so run only scripts you would run as code. `agent()` calls are limited by the run concurrency cap, run in parallel via `parallel()`, or chained with `pipeline()`.
- **Child runner (`runner.ts`)**: spawns each agent as a separate `pi --mode rpc --no-session` process with `PI_CHILD_AGENT=1`. It applies the role and `sessionKey` envelope, loads only allowlisted extensions from `children.json`, and reports usage and context markers back to the engine (which also records child usage into Pi's session ledger via `pi.appendUsage`).
- **Isolation**: children never load `pi-workflow-bg` itself, and the extension also refuses to run inside a child (`PI_CHILD_AGENT=1`). A workflow therefore cannot start nested workflows. Child access is further filtered in `allowlist.ts`.
- **Configuration (`roles.ts`, `templates.ts`, `flavors.mjs`, `allowlist.ts`, `limits.mjs`)**: roles, templates, flavors, and limits are read fresh from the agent directory or environment on each call, so edits apply without `/reload`.

### Files layout

- `extensions/pi-workflow-bg/index.ts`: extension entry point; tools, commands, hooks, and panel wiring.
- `extensions/pi-workflow-bg/engine.ts`: process-wide hub, run lifecycle, check-in timers, result records, and follow-up delivery.
- `extensions/pi-workflow-bg/panel.ts`: pure renderer for the live progress panel.
- `extensions/pi-workflow-bg/runner.ts`: child process runner, role/sessionKey envelope, extension allowlist, and usage/context marker forwarding.
- `extensions/pi-workflow-bg/runtime/`: vendored script runtime (VM script engine, meta parser, RPC agent, structured output, agent runner). Adapted from pi-dynamic-workflows (MIT, `runtime/LICENSE`).
- `extensions/pi-workflow-bg/roles.ts`, `templates.ts`, `flavors.mjs`, `allowlist.ts`, `limits.mjs`, `deadline.mjs`, `context.mjs`, `sessions.mjs`, `usage.ts`, `template-detail.mjs`: configuration, validation, formatting, sessions, and usage helpers.
- `extensions/pi-workflow-bg/skill/pi-workflow-bg/`: the bundled skill and its references.
- `workflows/`: example template scripts and the `flavors.json` template.

### Lifecycle and internals

1. `workflow_bg` validates the one shape (`agent`, `template`, or `script`), resolves roles, templates, flavors, and the active-run limit, then registers a run in the hub.
2. The runtime executes the script in the VM; each `agent()` call becomes a child `pi --mode rpc --no-session` process. Child prompts carry a NUL-delimited role/sessionKey envelope, and progress, usage, and context updates return to the engine as markers over the child RPC session.
3. While a background run continues, its check-in timer fires follow-ups at `checkin_seconds` intervals; `wait: true` races the run against the same interval and detaches into the background if it is still going. Cancelling aborts the run and kills its children; quitting Pi cancels running runs.
4. On finish, the engine closes out agents, removes run-owned sessions, writes the full JSON record to `~/.cache/pi-workflow-bg/<runId>.json`, and delivers the summary as a follow-up. Active runs keep their state across `/reload` and session switches.

Limits: up to 8 active runs by default (configurable with `PI_WORKFLOW_BG_MAX_RUNS`), 1 to 16 parallel agents per run (default 4), check-in and `wait: true` cap of 30 to 3000 seconds (default wait cap 120 seconds), and recent logs capped at 200 entries per run.

## Credits

The workflow runtime under `extensions/pi-workflow-bg/runtime/` is adapted from pi-dynamic-workflows by michaelliv:

- https://github.com/Michaelliv/pi-dynamic-workflows
- License: MIT (see `extensions/pi-workflow-bg/runtime/LICENSE`)

## License

MIT. See [LICENSE](LICENSE). The vendored runtime has its own MIT license in `extensions/pi-workflow-bg/runtime/LICENSE`.
