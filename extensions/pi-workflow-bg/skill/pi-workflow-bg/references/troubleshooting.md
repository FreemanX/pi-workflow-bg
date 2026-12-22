# workflow_bg errors and what to do

| Message (start) | Cause | Fix |
|---|---|---|
| `workflow_bg: N runs are already active (limit 8)` | The active-run cap is reached (default 8; `PI_WORKFLOW_BG_MAX_RUNS` sets a different limit) | Wait for one to finish (its result arrives by itself) or cancel one, then retry |
| `WARNING: ... already runs in this same directory` | Another active run uses the same cwd | Fine if both are read-only. Otherwise cancel this run and restart it in its own worktree |
| `Invalid workflow script: ...` | Script syntax or format | Follow references/scripts.md; the message includes the format |
| `only \`export const meta\` may use export ...` | `export default` or a wrapper function | Write plain top-level code after `meta` and end with `return` |
| `each meta phase must have a title string` | `phases: ['x']` | Use `phases: [{ title: 'x' }]` |
| `workflow_bg: pass exactly one of script/script_file, template, agent` | Zero or several shapes | Pass exactly one |
| `workflow_bg: checkin_seconds ... is required for background runs` | Missing or outside integer 30..3000 | Set it to an integer roughly equal to the expected duration (30..3000) |
| `workflow_bg: unknown agent option(s) ...` | A field outside the agent shape | Allowed: prompt, role, label, model, effort, sessionKey, timeoutSeconds. Put run-level fields (cwd, checkin_seconds, notify ...) at the top level |
| `workflow_bg: sessionKey is not a top-level option ...` | `sessionKey` at the top level | Put it in `agent: { ... }` or a script's `agent()` options |
| `workflow_bg: wait: true only supports notify "run"` | `wait` + per-agent notify | Drop one of them |
| `unknown role "x"; available roles: ...` | A typo or a missing role | Use a name from the list or the roles catalog |
| `unknown template "x"; available templates: ...` | A typo or a missing template | Use a name from the list or the templates catalog |
| `sessionKey "k" is in use by another call` | A call with that key is still running | Wait for it, or use another key |
| `invalid sessionKey` | Characters outside A-Z a-z 0-9 . _ - or longer than 64 | Choose a simpler key |
| `workflow_bg: cwd does not exist` | A wrong path or a worktree not yet created | Create the worktree first, then pass its path |
| `workflow_bg is not available inside a workflow child` | Called from a child agent | Children can't delegate; do the work directly or return what's needed to the manager |
| A result says `STOPPED: agent "x" failed` | An agent failed and `on_agent_failure` is "stop" (the default) | Read the error, fix the brief, relaunch; completed outputs are listed in the message |
