# workflow_bg recipes

Placeholders are in `<angle brackets>`. Each recipe says why it's shaped that way.

## 1. Implement a change with independent review and tests
Use for multi-file changes, new behavior, or design uncertainty; for a single file, few lines, or
no design question use recipe 2 (`dev-quick`) instead.
1. Create a worktree for the change (SKILL.md section 4).
2. Write the brief: goal, done criteria, context, constraints (SKILL.md section 3).
3. Start a multi-step script (or an installed review-loop template if your Workflow templates catalog has one) in the worktree:
   ```js
   workflow_bg({
     script: `
       export const meta = { name: "implement_and_review", description: "Implement, then review and test" };
       const coderKey = runKey("coder");
       phase("implement");
       const impl = await agent(args.task + "\\nCommit your changes locally on this branch.", { label: "coder", sessionKey: coderKey });
       phase("verify");
       const [review, tests] = await parallel([
         () => agent("Review the diff for bugs and edge cases against: " + args.task, { label: "reviewer" }),
         () => agent("Run and expand tests for: " + args.task, { label: "tester" }),
       ]);
       return { impl, review, tests };
     `,
     args: { task: "<brief>" },
     cwd: "<worktree>",
     checkin_seconds: 1200,
   })
   ```
   (Add `role: "<role>"` to each `agent()` call if matching roles are installed in your Workflow roles catalog.)
4. Work on something else or end your turn. The result summarizes the implementation, review findings, and test outcomes.
5. Verify (read the diff, run the key test), then remove the worktree with `git worktree remove <worktree>`: its work is committed on
   the branch. Merge the branch only when the user asks.

Why: a coder, a reviewer and a tester, each with its own context, catch more than one agent checking
its own work, and the worktree keeps their edits out of your checkout.

## 2. Implement a small change with a quick check
Use for a single file, a few lines, or no design question; for multi-file changes, new behavior,
or design uncertainty use recipe 1 instead.
1. Create a worktree for the change (SKILL.md section 4).
2. Write the brief: goal, done criteria, context, constraints (SKILL.md section 3).
3. Start `dev-quick` (if installed in your Workflow templates catalog) in the worktree:
   ```
   workflow_bg({ template: "dev-quick", args: { task: "<brief>" },
                 cwd: "<worktree>", checkin_seconds: <expected seconds, e.g. 600> })
   ```
4. Work on something else or end your turn. The result lists the commit, any remaining
   findings, and the coder and checker summaries.
5. Verify (read the diff, run the key test), then remove the worktree with `git worktree remove <worktree>`: its work is committed on
   the branch. Merge the branch only when the user asks.

Why: one coder pass plus a review-and-test check catches mistakes without a heavier loop's cost,
and the worktree keeps edits out of your checkout.

## 3. Plan first, then build (design-level work)
1. Ask a coder for a plan only, under a `sessionKey`:
   ```
   workflow_bg({ agent: { role: "coder", sessionKey: "plan-<task>",
                          prompt: "Return an implementation plan only (no code) for: <brief>" },
                 cwd: "<worktree>", wait: true, checkin_seconds: 600 })
   ```
2. Review the plan; settle open questions with the user.
3. Build with the same `sessionKey` (either with the `agent` shape or inside a script's `agent()` call), so it keeps its plan:
   ```
   workflow_bg({ agent: { role: "coder", sessionKey: "plan-<task>",
                          prompt: "Implement the agreed plan with these adjustments: <agreed changes>" },
                 cwd: "<worktree>", checkin_seconds: 1200 })
   ```
Why: a mistaken design is cheapest to fix before code exists, and the continued session means the
coder doesn't re-derive its plan.

## 4. Several independent changes in parallel
- One worktree and one run per change, e.g. one `dev-quick`, custom template, script, or coder agent each, with its own `cwd`.
- After they finish, verify each branch and report them; when the user asks to merge, merge them one by one and resolve conflicts yourself.
- DAG first (SKILL.md section 6): list chunks and dependencies before launching. Example: A and B are
  independent, C needs A's output - launch A+B together, then C once A finishes.

Why: agents in one run share a directory, so parallel writers need separate runs.

## 5. Research fan-out
- Known questions answered and combined:
  ```
  workflow_bg({ template: "parallel-research",
                args: { questions: [ { role: "code-search", question: "<q1>" },
                                     { role: "code-search", question: "<q2>" } ] },
                checkin_seconds: 600 })
  ```
- To act on each answer as it lands, use a script with `parallel()` and `notify: "agent"`.
- Research is read-only, so these runs may share your cwd.

Why: exploration output stays in the children's context; you get the conclusions and sources.

## 6. A slow command or investigation in the background
```
workflow_bg({ agent: { prompt: "<run X in <dir>, report the output and the exit code>" },
              checkin_seconds: <expected seconds> })
```
Use `wait: true` only if you need the answer before anything else. If a check-in shows no
progress beyond what the command should take, cancel and report instead of changing the interval.

## 7. A follow-up or fix round with the same agent
Call again with the same `sessionKey` (agent shape, or a script's `agent()` options); the agent
continues its conversation. A key can be used by one call at a time ("in use" otherwise).

## 8. Large batch edits
- Split by independent file groups: one run and one worktree per group, or
- one run in one worktree that processes the groups one after another (a script `pipeline`, or a
  sequential loop over `agent()` calls).
Give each agent the exact file list and the transformation, and ask for a list of changed files
plus anything it couldn't do.

