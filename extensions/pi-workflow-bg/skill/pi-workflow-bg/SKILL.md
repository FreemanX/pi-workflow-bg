---
name: pi-workflow-bg
description: "Use when delegating work to workflow_bg child agents: review+tests, parallel tasks, research, batch edits. Read on check-in, error, or result. Not for CI, tmux, or shell jobs."
metadata:
  author: FreemanX
  tags: [pi, workflows, orchestration, subagents, delegation]
---

# Delegating with workflow_bg

`workflow_bg` starts background runs of child agents (separate pi processes). Each run's result comes
back to you as a follow-up message. You stay the manager: you decide what to delegate, write the
brief, choose where it runs, and verify what comes back. The children know only what the brief tells
them, and their final message is all you get back.

## Purpose

Delegate work to background child agents so raw output stays in their context and only the
conclusion comes back to you. Use this skill to choose what to delegate, pick the shape and role,
write the brief, choose where the run executes, monitor check-ins, and verify and merge results.

## Prerequisites

- The `workflow_bg` tool is available in your session. It is not available inside a workflow child.
- Installed workflow templates (for example `dev-quick`, `parallel-research`) and roles (for example
  `code-search`, `coder`) are listed in your prompt catalogs.
- Parallel writing agents need a git repository where you can create one worktree per writer.

## Instructions

### 1. Delegate or do it yourself
The main reason to delegate is to protect your context: raw output stays with the child, only the
conclusion comes back. Delegation has fixed costs (a cold start, a brief, checking the result), so:

| Do it yourself | Delegate |
|---|---|
| The file, symbol or value is already known (a single lookup) | The task matches an installed template (e.g. dev-quick, parallel-research) (-> sec 2) |
| About three parallel tool calls in one turn cover it, and the user did not ask for review, tests or parallel work | Independent work streams can run concurrently (-> secs 5/6) |
| Conversational turns, short deterministic steps (about 3 tool calls), anything needing full context or reacting step by step | The job means reading across several files and only the conclusion matters (single lookups of known facts stay DIY) (-> sec 2) |
| You are a workflow child (do not re-delegate) | You are not confident a search will hit within a few tries (-> sec 2) |

### 2. Pick the shape
| You need | Shape |
|---|---|
| One agent, e.g. a search or a helper | agent `{ agent: { prompt, role? } }` |
| A small change: single file, few lines, no design question | template `dev-quick` (if installed) or a short script |
| A larger change: multi-file, new behavior, or design uncertainty | a multi-step script (or your own installed template; see references/recipes.md) |
| Several research questions answered and combined | template `parallel-research` (if installed) or a script |
| Anything else: fan-out, pipelines, mixed roles | script `{ script }` (see references/scripts.md) |

Templates: see the Workflow templates catalog in your prompt for args (required end with `*`);
read the template file for setup and the full returns contract.
Roles: see the Workflow roles catalog in your prompt; pick by name (e.g. code-search, coder).
A fitting role gives the child the right instructions and tools; with no fitting
role, use a plain prompt.

### 3. Write the brief
A child starts cold, so the brief carries everything it needs:
- **Goal and done criteria:** what must be true at the end, and how to show it (a command, a test).
- **Context:** file paths, commands, decisions already made, what you tried. Paste facts; don't say "as discussed".
- **Constraints:** what not to touch, no installs, no pushes.
- **Where:** the working directory (section 4).
- **What to return:** a compact summary with paths and evidence, not a transcript. Big output goes in files.
- **No delegation:** don't ask the child to delegate (it mechanically cannot - no nested workflows);
  give it the work to execute directly.

### 4. Choose where it runs
All agents in one run share the run's `cwd` (default: the session cwd).
- **One writing agent per worktree.** Parallel writers go in separate runs, each with its own worktree
  `cwd`, or run one after another. Two writers in one checkout mix edits, commits and test runs.
  Read-only agents (search, review) may share a directory.
- **Create a worktree:** `git worktree add ../<repo>-<task> -b <branch>`. Pass its path as `cwd`. Remove it with `git worktree remove <path>` once the run's work is committed on its branch and verified; the branch keeps the commits.
- Do not run a writing run in your main checkout while you or other agents work there.

### 5. Launch: background or wait
- **Background (default):** set `checkin_seconds` to roughly the expected duration (integer, 30..3000 s).
  That is a periodic check-in: while the run continues you get a follow-up every interval with a
  snapshot and a cancel-or-change choice; the same interval repeats until the run finishes or fails
  (the longest gap between check-ins is 50 minutes), and the result always arrives. Then keep
  working on something that doesn't conflict, or end your turn.
- **`wait: true`** only when you can't continue without the answer. It waits at most `checkin_seconds`
  (default 120), then the run carries on in the background.
- **`notify: "agent"`** delivers each agent's output as it finishes (useful for fan-out); a label list
  (with `*`) filters. The default `"run"` sends one message at the end.
- **`sessionKey`** (in `agent: {...}` or a script's `agent()` options) when you'll talk to the same agent
  again: a plan, then the build; a fix round. The same key continues its conversation.
- **Cost:** `effort` defaults to medium; raise it for hard work, lower it for mechanical tasks. At most 8 runs at
  once by default (`PI_WORKFLOW_BG_MAX_RUNS` changes the cap); inside a run 4 agents go in parallel by default
  (`concurrency` up to 16).

#### Flavors
- `flavor` is a template arg (`default` | `high-stakes` | `budget`); per step override via `models`.
- Default: each step uses the flavor's configured model. The coder, test-drafter and test-runner roles write test code; review and judge steps review it.
- Do not pick `high-stakes` yourself - only when the user asks, and the human is prompted to approve.
- Do not pick `budget` yourself - when the work is easy,
  suggest `budget` to the user and let them decide.

### 6. Schedule several runs before launching
Inventory all chunks and their dependencies before launching the first run - launching the first
run before listing the rest is a mistake, uninventoried work always serializes. Then pick the shape:
one script run with phases when chunks share a cwd or are read-only (ordering enforced by code, one
result message - preferred); separate concurrent runs only for parallel writers (own worktree each),
separate failure domains, or incremental results. Fan-out edits to files in one checkout that do not
interact go in one script run with a shared cwd (script fan-out), not separate agent runs; separate
runs and worktrees only when each writer needs its own checkout (e.g. each builds and tests in
isolation). Launch non-dependent work together (up to 8 runs
at once by default, or the `PI_WORKFLOW_BG_MAX_RUNS` cap); anything left sequential carries a stated reason (B waits for A only if B needs A's
output). See references/recipes.md for the shapes.
For two or three small independent features, prefer parallel `dev-quick` runs (or one script) over a
multi-round review loop per feature; reserve multi-round review loops for changes with design
questions or multi-file risk.

### 7. While it runs
- **Do not poll.** The result always arrives by itself; while the run continues a check-in arrives
  every interval (at most 50 minutes apart). Do not poll proactively: use `workflow_bg_status` only
  when the user asks or you debug.
- **At each check-in:** you get a snapshot with a choice. Decide now: agents progressing and you can
  wait -> do nothing, the next check-in comes in one interval and you still hear when it finishes or
  fails. No progress you can explain, looping, or off-task -> `workflow_bg_cancel`, then relaunch with
  a tighter brief. To change the rhythm -> `workflow_bg_checkin` with a new interval (30..3000 s).
- **`workflow_bg_checkin`** changes the check-in interval (seconds from now, 30..3000 s; the new
  interval repeats for every later check-in); call it only to change the rhythm, do not call it to
  quiet a stuck run.
- **Once delegated, wait.** Don't re-run the work yourself, just wait for the result; do not state or
  act on a pending run's result before it arrives (no predicting or fabricating it).
- Runs survive `/reload` and session switches; quitting pi cancels them. The user can type `/wfbg` for
  panel details, `/wfbg template-list` (also `/wfbg-templates`) for the template list, and `/wfbg-usage` for this session's workflow tokens.

### 8. When results arrive
- **A result is a claim.** Verify what matters: run the test, read the diff, open the file.
- **Merge** only when the user asks: then bring each worktree's branch into the branch the user names yourself (rebase, cherry-pick or merge). Remove each worktree with `git worktree remove <path>` once its work is committed on its branch.
  Templates such as `dev-quick` finish with commits on a feature branch: verify them, then
  merge the branch yourself when the user asks. Do not merge or push without the user.
- **Failures:** by default one failed agent stops the run with a STOPPED message listing the completed
  outputs. Decide: fix the brief and relaunch, or continue by hand. Pass
  `on_agent_failure: "continue"` only when partial results are fine.
- The full output of every run is saved at `~/.cache/pi-workflow-bg/<runId>.json`.

## Examples

Run one read-only agent in the background and wait for a check-in if it takes longer than expected:

```js
workflow_bg({
  agent: {
    prompt: "Audit docs/ for stale CLI flags; return file, line, and suggested fix.",
    label: "docs-audit",
  },
  cwd: "/repo",
  checkin_seconds: 300,
  notify: "agent",
})
```

See `references/recipes.md` for end-to-end recipes (review loop, small change, plan-then-build,
parallel features, research fan-out, background helper, follow-up rounds, batch edits) and
`references/scripts.md` for the script shape, globals and patterns.

## Limitations

- Child agents see only the brief; they do not see your conversation or other children's work.
- All agents in one run share one `cwd`; parallel writers need separate runs and worktrees.
- Children cannot delegate (no nested workflows).
- At most 8 runs are active by default (`PI_WORKFLOW_BG_MAX_RUNS` changes the cap).
- Runs survive `/reload` and session switches, but quitting pi cancels them.

## Troubleshooting

See `references/troubleshooting.md` for each `workflow_bg` error message prefix, its cause, and its
fix (for example same-directory warnings, `sessionKey` misuse, and missing `checkin_seconds`).
