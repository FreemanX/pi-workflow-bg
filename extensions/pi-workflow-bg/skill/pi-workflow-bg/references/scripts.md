# workflow_bg scripts

Use a script when neither the agent shape nor a template fits: a fan-out with your own prompts, a
pipeline, mixed roles, or structured output. Pass it as `script` (inline) or `script_file` (a path).

## Shape
Placeholders, not runnable code:
```
export const meta = { name: '<name>', description: '<what it does>' };
const <out> = await parallel([() => agent('<task>', { role: '<role>' }), () => agent('<task>', { label: '<label>' })]);
return { <compact summary> };
```
- `meta` is the only export. The rest is plain top-level code (`await` works at the top level). No
  `export default`, no wrapper function, no imports.
- `meta` needs `name` and `description`; optional `whenToUse` and `phases: [{ title: '<title>' }]`.
  (Template files under `<agentDir>/workflows/*.js` require `meta.name` to match `^[a-z0-9-]+$` and the file name without `.js`.)
- End with `return` of a compact JSON value: summaries, paths, verdicts. Big outputs belong in files.
- The script runs deterministically: `Date.now`, `new Date`, `Math.random`, `performance`, `require`
  and `fs` are unavailable.

## Globals
| Global | What it does |
|---|---|
| `agent(prompt, { label, role, sessionKey, model, effort, schema, timeoutSeconds, phase })` | Runs one child agent; resolves to its final text, or to a parsed object when `schema` (a JSON Schema) is given; resolves to `null` if the agent fails (with `on_agent_failure: "continue"`) |
| `parallel([() => agent(...), ...])` | Runs the functions concurrently (up to the run's `concurrency`, default 4). Pass functions, not promises |
| `pipeline(items, stage1, stage2, ...)` | Each item flows through the stages; a stage is called as `stage(prev, originalItem, index)`. Items run concurrently; a failing item becomes `null` |
| `phase('<title>')` | Labels the following agents in the panel and the result |
| `log('<msg>')` | Adds a line to the run log |
| `args` | The `args` you passed to workflow_bg |
| `cwd` | The run's working directory |
| `runKey('<name>')` | Returns a run-scoped session key (`r<runId>-<name>`) cleaned up automatically when the run ends |
| `pick('<step>')` | Returns `{ model, effort? }` resolved from `<agentDir>/workflows/flavors.json` for that step |
| `flavorInfo` | `{ flavor, models }` resolved for this run (or `{ flavor: null, models: {}, error }` if no `flavors.json` loaded) |
| `console` | `console.log`/`info`/`warn`/`error` forward to the run log |

## Patterns (placeholders)
Fan-out, then synthesis:
```
export const meta = { name: '<name>', description: '<fan-out then combine>' };
phase('<research>');
const parts = await parallel(<items>.map((<x>) => () => agent('<question about x>', { role: 'code-search', label: '<x>' })));
phase('<synthesis>');
const answer = await agent('<combine these findings>: ' + JSON.stringify(parts));
return { answer };
```

Pipeline (each item goes through several steps):
```
export const meta = { name: '<name>', description: '<per-item steps>' };
const results = await pipeline(<items>,
  (<item>) => agent('<step 1 for item>'),
  (<prev>, <item>) => agent('<step 2 using prev>'));
return { results };
```

Structured output:
```
const verdict = await agent('<review X>', { role: 'reviewer',
  schema: { type: 'object', properties: { approve: { type: 'boolean' }, findings: { type: 'array', items: { type: 'string' } } }, required: ['approve'] } });
```

## Reminders
- Parallel writers in one script share one directory; give writers separate runs (SKILL.md section 4).
- Keep prompts self-contained; a child doesn't see your conversation or the other children's work
  unless you pass it in.
