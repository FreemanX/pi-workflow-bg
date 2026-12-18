// dev-quick: implement a small change with one coder pass plus a review-and-test check.
// Purpose: light loop for a single file, a few lines, or no design question; at most one fix round, no extra review pass.
// Setup: create a worktree for the change (`git worktree add ../<repo>-<task> -b <branch>`)
//   and pass it as workflow_bg cwd; never run dev-quick in your main checkout.
// Args: task (string, REQUIRED): the brief to implement.
//   flavor (string, optional): default | high-stakes (needs human approval) | budget.
//   models (object, optional): per-step override, tier name or { tier?, model?, effort? }.
// Flow: coder (coder-first) then the checker loop: plan (findings + mode none|self|drafter) ->
//   optional drafter -> runner (logs under /tmp/wfbg-<runner key>/round<N>/) -> judge, looping
//   back to the drafter while the judge lists needs_drafter (at most 2 drafter passes per round).
//   At most one fix round: coder-retry then the checker loop again on the same checker key.
//   Sessions are run-scoped (runKey): the checker key stays stable across both rounds; the retry
//   reuses the first coder key when both coder picks agree, else a fresh key with a handoff packet.
//   Coders commit locally only; finish() folds commits once, after the
//   checker, on approved and changes_remaining (never on blocked or agent_failed). Finish line: commits on a feature branch.
// Returns: { state, rounds, change: { commit?, files }, remaining: { findings },
//   nits, blocked_reason, coder: { status, summary, checks }, checker: { verdict, tests_run, tests_passed, test_commit },
//   flavor, models }. flavor/models echo flavorInfo (what ran).
//   States: approved, changes_remaining, blocked, agent_failed.
// Example: workflow_bg({ template: "dev-quick", args: { task: "<brief>" }, cwd: "<worktree>", checkin_seconds: 600 })
// FLOW-BEGIN
// dev-quick: one coder pass, one checker, at most ONE fix round
// Legend: +--+ agent  < > decision  (( )) exit  null -> EXIT agent_failed
//
//   task (+ flavor, models)
//         |
//         v
//   +--------------------------------+
//   | 1  coder-first        [coder]  |--- blocked / plan ---> (( EXIT blocked ))
//   |    smallest complete change    |
//   +--------------------------------+
//         | done
//         v
//   +--------------------------------+
//   | 2  checker plan      [tester]  |
//   |    review diff, plan tests     |
//   +--------------------------------+
//         |
//         v
//   < test mode? >--- none, no cmds -----------------------> to 5 (skip the run)
//         |--- self: tester edited the tests (<20 lines) --> to 4
//         | drafter
//         v
//   +--------------------------------+
//   | 3  drafter       [test-drafter]|
//   |    writes tests per the spec   |
//   +--------------------------------+
//         |
//         v
//   +--------------------------------+
//   | 4  runner         [test-runner]|
//   |    run cmds, logs in /tmp/...  |
//   +--------------------------------+
//         |
//         v
//   +--------------------------------+
//   | 5  checker judge     [tester]  |
//   |    verdict, tests_passed, gaps |
//   +--------------------------------+
//         |
//         v
//   < gaps and fewer than 2 drafter passes? >--- yes ---> back to 3 (drafter)
//         | no (leftover gaps become findings)
//         v
//   < approve, no open items, tests pass? >--- yes ---> (( EXIT approved ))
//         | no
//         v
//   < first round? >--- no ---> (( EXIT changes_remaining ))
//         | yes
//         v
//   +--------------------------------+
//   | 6  coder-retry        [coder]  |--- blocked / plan ---> (( EXIT blocked ))
//   |    fix items; tests stay apart |
//   +--------------------------------+
//         |   same coder key if picks agree, else fresh session + handoff
//         v
//   back to 2 (same checker session)
// FLOW-END
export const meta = {
  name: 'dev-quick',
  description: 'Implement a small change with one coder pass plus a review-and-test check; use for a single file, a few lines, or no design question.',
  args: {
    task: { description: 'the brief to implement', required: true, type: 'string' },
    flavor: { description: 'default | high-stakes (needs human approval) | budget', type: 'string' },
    models: { description: 'per-step override, tier name or { tier?, model?, effort? }', type: 'object' },
  },
};
if (typeof args.task !== 'string' || !args.task.trim()) throw new Error('dev-quick: args.task must be a non-empty string');
const coderSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'plan', 'blocked'] },
    decision_needed: { type: 'string' },
    change: {
      type: 'object',
      properties: {
        commit: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
      },
      required: ['files'],
    },
    summary: { type: 'string' },
    checks: { type: 'array', items: { type: 'string' } },
    previous: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          item: { type: 'string' },
          fixed: { type: 'boolean' },
          why: { type: 'string' },
        },
        required: ['item', 'fixed'],
      },
    },
  },
  required: ['status', 'change', 'summary', 'checks', 'previous'],
};
const checkerPlanSchema = {
  type: 'object',
  properties: {
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'finding', 'nit'] },
          where: { type: 'string' },
          issue: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'where', 'issue', 'fix'],
      },
    },
    understanding: { type: 'string' },
    mode: { type: 'string', enum: ['none', 'self', 'drafter'] },
    spec: { type: 'string' },
    commands: { type: 'array', items: { type: 'string' } },
    self_edit_lines: { type: 'number' },
    test_commit: { type: 'string' },
  },
  required: ['findings', 'understanding', 'mode', 'spec', 'commands', 'self_edit_lines', 'test_commit'],
};
const checkerJudgeSchema = {
  type: 'object',
  properties: {
    verdict: { type: 'string', enum: ['approve', 'changes_requested'] },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { type: 'string', enum: ['blocker', 'finding', 'nit'] },
          where: { type: 'string' },
          issue: { type: 'string' },
          fix: { type: 'string' },
        },
        required: ['severity', 'where', 'issue', 'fix'],
      },
    },
    tests_run: { type: 'array', items: { type: 'string' } },
    tests_passed: { type: 'boolean' },
    needs_drafter: { type: 'array', items: { type: 'string' } },
  },
  required: ['verdict', 'findings', 'tests_run', 'tests_passed', 'needs_drafter'],
};
const drafterSchema = {
  type: 'object',
  properties: {
    files: { type: 'array', items: { type: 'string' } },
    commit: { type: 'string' },
    notes: { type: 'string' },
  },
  required: ['files', 'commit', 'notes'],
};
const runnerSchema = {
  type: 'object',
  properties: {
    commands: { type: 'array', items: { type: 'string' } },
    passed: { type: 'number' },
    failed: { type: 'number' },
    summary: { type: 'string' },
    failures: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          short: { type: 'string' },
        },
        required: ['name', 'short'],
      },
    },
    log_files: { type: 'array', items: { type: 'string' } },
  },
  required: ['commands', 'passed', 'failed', 'summary', 'failures', 'log_files'],
};
const strList = (value) => (Array.isArray(value) ? value.filter((x) => typeof x === 'string') : []);
const openItems = (checker) => {
  const findings = checker !== null && typeof checker === 'object' && Array.isArray(checker.findings) ? checker.findings : [];
  return findings.filter((f) => f !== null && typeof f === 'object' && (f.severity === 'blocker' || f.severity === 'finding'));
};
const nitItems = (checker) => {
  const findings = checker !== null && typeof checker === 'object' && Array.isArray(checker.findings) ? checker.findings : [];
  return findings.filter((f) => f !== null && typeof f === 'object' && f.severity === 'nit');
};
const changeOf = (coder) => {
  const change = coder !== null && typeof coder === 'object' && coder.change !== null && typeof coder.change === 'object' ? coder.change : {};
  const files = Array.isArray(change.files) ? change.files.filter((x) => typeof x === 'string') : [];
  const out = { files };
  if (typeof change.commit === 'string' && change.commit) out.commit = change.commit;
  return out;
};
const coderPart = (coder) => ({
  status: coder !== null && typeof coder === 'object' && typeof coder.status === 'string' ? coder.status : 'done',
  summary: coder !== null && typeof coder === 'object' && typeof coder.summary === 'string' ? coder.summary : '',
  checks: coder !== null && typeof coder === 'object' ? strList(coder.checks) : [],
});
const checkerPart = (checker) => ({
  verdict: checker !== null && typeof checker === 'object' && typeof checker.verdict === 'string' ? checker.verdict : 'changes_requested',
  tests_run: checker !== null && typeof checker === 'object' ? strList(checker.tests_run) : [],
  tests_passed: checker !== null && typeof checker === 'object' && typeof checker.tests_passed === 'boolean' ? checker.tests_passed : false,
  test_commit: checker !== null && typeof checker === 'object' && typeof checker.test_commit === 'string' ? checker.test_commit : '',
});
const changeDesc = (coder) => {
  const change = changeOf(coder);
  const summary = coder !== null && typeof coder === 'object' && typeof coder.summary === 'string' ? coder.summary : '';
  return 'commit: ' + (change.commit || 'none') + ', files: ' + (change.files.join(', ') || 'none') + '. Summary: ' + summary;
};
const reasonOf = (coder) => (coder !== null && typeof coder === 'object' && typeof coder.decision_needed === 'string' ? coder.decision_needed : '');
// Same model AND effort = continue the first coder session; else a fresh retry session.
const coderFirstKey = runKey('coder1');
const coderFirstPick = pick('coder-first');
const coderRetryPick = pick('coder-retry');
const coderRetryKey = (coderFirstPick.model === coderRetryPick.model && coderFirstPick.effort === coderRetryPick.effort)
  ? coderFirstKey
  : runKey('coder');
const checkerKey = runKey('checker');
const drafterKey = runKey('drafter');
const runnerKey = runKey('runner');
let round = 1;
let coderResult = null;
let coderFirst = null;
let checkerResult = null;
let checkerTestCommit = '';
const result = (state, extra = {}) => ({
  state, rounds: round, change: changeOf(coderResult),
  remaining: { findings: [] },
  nits: nitItems(checkerResult), blocked_reason: '',
  coder: coderPart(coderResult), checker: checkerPart(checkerResult),
  flavor: flavorInfo.flavor, models: flavorInfo.models,
  ...extra,
});
// Finish once, at the end: one commit only ever holds a reviewed and tested change. finish() runs
// on the exits whose last commit went through review and tests; blocked, plan and agent_failed
// exits fold nothing (the commits stay local for the main agent).
const finish = async (state, extra = {}) => {
  const testCommit = checkerTestCommit;
  const submitPrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. The coder reports:\n' + JSON.stringify(coderResult) + '\nChange: ' + changeDesc(coderResult) + '\nLatest test commit: ' + (testCommit || 'none') + '\nReview and tests are done (state: ' + state + '); this is the final step. Change no file content. Fold the change and its test commits into ONE commit, check that its content equals the reviewed commits (the diff between them is empty), and leave the commits on the feature branch: do not merge or push them. Return structured output with status, change (with the commit), summary, checks and previous (empty).';
  const submitted = await agent(submitPrompt, { label: 'coder submit', role: 'coder', sessionKey: coderRetryKey, schema: coderSchema, ...pick('coder-retry') });
  if (submitted === null) return result('agent_failed', { ...extra, agent: 'coder submit' });
  if (submitted.status === 'blocked') return result('blocked', { ...extra, blocked_reason: reasonOf(submitted) });
  const before = changeOf(coderResult);
  const after = changeOf(submitted);
  const change = { files: after.files.length > 0 ? after.files : before.files };
  if (after.commit || before.commit) change.commit = after.commit || before.commit;
  coderResult = { ...coderResult, change };
  return result(state, extra);
};
// One checker round: plan -> optional drafter -> runner -> judge, looping back to the
// drafter while the judge lists gaps (at most 2 drafter passes per round; leftover gaps join
// the findings so they stay visible). Returns { checker, testCommit } or { failed: label }.
const checkerFlow = async (round) => {
  const logDir = '/tmp/wfbg-' + runnerKey + '/round' + round + '/';
  const seenNote = round === 1 ? 'none (first round)' : 'in this conversation (same session; check each against this version, do not repeat them)';
  const planPrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. The coder reports:\n' + JSON.stringify(coderResult) + '\nChange: ' + changeDesc(coderResult) + '\nYour previous findings:\n' + seenNote + '\nReview the change against the task (correctness, edge cases) AND plan the tests: state your understanding, then pick a mode. Small fixes you can cover yourself (mode self: edit or add test files only, under 20 lines total, show each new test can fail with a temporary break you restore, commit by explicit path). Bigger or missing coverage (mode drafter: write a precise spec: files, scenarios, expected values FROM THE BRIEF, not from current output, plus what to show-can-fail). Nothing new to test (mode none). List the exact commands that prove the change. Return structured output with findings (severity blocker/finding/nit, where, issue, fix), understanding, mode, spec, commands, self_edit_lines and test_commit.';
  const plan = await agent(planPrompt, { label: 'checker r' + round, role: 'tester', sessionKey: checkerKey, schema: checkerPlanSchema, ...pick('tester') });
  if (plan === null) return { failed: 'checker r' + round };
  let mode = plan !== null && typeof plan === 'object' && typeof plan.mode === 'string' ? plan.mode : 'none';
  const spec = plan !== null && typeof plan === 'object' && typeof plan.spec === 'string' ? plan.spec : '';
  if (mode !== 'none' && mode !== 'self' && mode !== 'drafter') {
    log('unknown test plan mode "' + mode + '", treating as "' + (spec ? 'drafter' : 'none') + '"');
    mode = spec ? 'drafter' : 'none';
  }
  const commands = strList(plan.commands);
  let testCommit = plan !== null && typeof plan === 'object' && typeof plan.test_commit === 'string' ? plan.test_commit : '';
  let drafterPasses = 0;
  let runnerSummary = 'no commands to run';
  const drafterPass = async (gaps) => {
    const brief = gaps === null ? 'Write ONLY test files per this spec:\n' + spec : 'The judge found these gaps; cover them (test files only):\n' + gaps.join('\n') + '\nSpec for context:\n' + spec;
    const drafterPrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. ' + brief + '\nShow each new test can fail (temporary break, restored; production files stay clean per git status). Commit test files by explicit path locally. Return structured output with files, commit and notes.';
    const drafted = await agent(drafterPrompt, { label: 'drafter r' + round, role: 'test-drafter', sessionKey: drafterKey, schema: drafterSchema, ...pick('drafter') });
    if (drafted === null) return 'drafter r' + round;
    drafterPasses += 1;
    if (typeof drafted.commit === 'string' && drafted.commit) testCommit = drafted.commit;
    return null;
  };
  const runnerPass = async () => {
    const runnerPrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. Run these commands exactly, in order:\n' + (commands.join('\n') || 'none') + '\nRedirect the full raw output of each command to its own log file under ' + logDir + ' (create the dir; it is outside the worktree). Edit no files, judge no code-vs-test blame, dump no raw logs in your reply. Return structured output with commands, passed, failed, summary, failures (name, short) and log_files.';
    const ran = await agent(runnerPrompt, { label: 'runner r' + round, role: 'test-runner', sessionKey: runnerKey, schema: runnerSchema, ...pick('runner') });
    if (ran === null) return 'runner r' + round;
    const ranCommands = strList(ran.commands);
    const ranSummary = ran !== null && typeof ran === 'object' && typeof ran.summary === 'string' ? ran.summary : '';
    const ranFailures = ran !== null && typeof ran === 'object' && Array.isArray(ran.failures) ? ran.failures : [];
    runnerSummary = 'commands: ' + (ranCommands.join(', ') || 'none') + '; passed: ' + ran.passed + ', failed: ' + ran.failed + '; summary: ' + ranSummary + '; failures: ' + JSON.stringify(ranFailures);
    return null;
  };
  if (mode === 'drafter') {
    const missed = await drafterPass(null);
    if (missed !== null) return { failed: missed };
  }
  if (!(mode === 'none' && commands.length === 0)) {
    const missed = await runnerPass();
    if (missed !== null) return { failed: missed };
  }
  while (true) {
    const judgePrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. The runner reports:\n' + runnerSummary + '\nLog dir: ' + logDir + ' (read log files selectively yourself; the full output is there, not in this conversation).\nTest commit so far: ' + (testCommit || 'none') + '.\nReturn the final check: structured output with verdict, findings, tests_run, tests_passed and needs_drafter (gaps the drafter must still cover, empty when done).';
    const judge = await agent(judgePrompt, { label: 'checker r' + round + ' judge', role: 'tester', sessionKey: checkerKey, schema: checkerJudgeSchema, ...pick('tester') });
    if (judge === null) return { failed: 'checker r' + round + ' judge' };
    const gaps = judge !== null && typeof judge === 'object' ? strList(judge.needs_drafter) : [];
    if (gaps.length === 0 || drafterPasses >= 2) {
      if (gaps.length > 0) judge.findings = [...(Array.isArray(judge.findings) ? judge.findings : []), ...gaps.map((g) => ({ severity: 'finding', where: 'tests', issue: 'uncovered: ' + g, fix: 'cover with a test' }))];
      judge.test_commit = testCommit;
      return { checker: judge, testCommit };
    }
    const missed = await drafterPass(gaps);
    if (missed !== null) return { failed: missed };
    const rfailed = await runnerPass();
    if (rfailed !== null) return { failed: rfailed };
  }
};
phase('round 1');
const coderPrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. Implement the smallest complete change that meets the task, nothing more. Commit locally per your role (title only); do not submit: the finish step folds commits once review and tests are done. Return structured output with status, change, summary, checks and previous (empty on round 1).';
coderResult = await agent(coderPrompt, { label: 'coder r1', role: 'coder', sessionKey: coderFirstKey, schema: coderSchema, ...pick('coder-first') });
if (coderResult === null) return result('agent_failed', { agent: 'coder r1' });
if (coderResult.status === 'blocked') return result('blocked', { blocked_reason: reasonOf(coderResult) });
if (coderResult.status === 'plan') return result('blocked', { blocked_reason: reasonOf(coderResult) || 'coder returned a plan instead of a change' });
coderFirst = coderResult;
const check1 = await checkerFlow(1);
if (check1.failed) return result('agent_failed', { agent: check1.failed });
checkerResult = check1.checker;
checkerTestCommit = check1.testCommit;
if (checkerResult.verdict === 'approve' && openItems(checkerResult).length === 0 && checkerResult.tests_passed === true) return await finish('approved');
round = 2;
phase('round 2');
const missing = (v) => (typeof v === 'string' ? v : '(missing)');
const items = openItems(checkerResult).map((f) => '- [' + missing(f.severity) + '] ' + missing(f.where) + ': ' + missing(f.issue) + ' (fix: ' + missing(f.fix) + ')');
const testsRun = strList(checkerResult.tests_run).join(', ') || 'none';
const testsPassed = checkerResult.tests_passed === true ? 'pass' : 'fail';
let fixPrompt;
if (coderRetryKey === coderFirstKey) {
  fixPrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. Address every item below, keeping the change minimal. Leave the checker test commit as its own commit (the finish step folds it); re-run your checks and commit locally; do not submit.\n\nChecker blockers and findings:\n' + (items.length > 0 ? items.join('\n') : 'none') + '\n\nChecker tests: ' + testsRun + ' (' + testsPassed + ')\nChecker test commit: ' + (checkerTestCommit || 'none') + '\n\nReturn structured output with status, change, summary, checks and previous (each item above: fixed, or not fixed and why).';
} else {
  const firstSummary = coderFirst !== null && typeof coderFirst === 'object' && typeof coderFirst.summary === 'string' ? coderFirst.summary : '';
  const firstChange = changeOf(coderFirst);
  fixPrompt = 'Task: ' + args.task + '\nWork in ' + cwd + '. HANDOFF PACKET (fresh session; round 1 is NOT in this conversation). Address every item below, keeping the change minimal. Leave the checker test commit as its own commit (the finish step folds it); re-run your checks and commit locally; do not submit.\n\nCoder-first summary: ' + firstSummary + '\nCoder-first commit: ' + (firstChange.commit || 'none') + '\nCoder-first files: ' + (firstChange.files.join(', ') || 'none') + '\n\nChecker blockers and findings:\n' + (items.length > 0 ? items.join('\n') : 'none') + '\n\nChecker tests: ' + testsRun + ' (' + testsPassed + ')\nChecker test commit: ' + (checkerTestCommit || 'none') + '\n\nReturn structured output with status, change, summary, checks and previous (each item above: fixed, or not fixed and why).';
}
const fixed = await agent(fixPrompt, { label: 'coder r2', role: 'coder', sessionKey: coderRetryKey, schema: coderSchema, ...pick('coder-retry') });
if (fixed === null) return result('agent_failed', { agent: 'coder r2', remaining: { findings: openItems(checkerResult) } });
coderResult = fixed;
if (fixed.status === 'blocked') return result('blocked', { blocked_reason: reasonOf(fixed), remaining: { findings: openItems(checkerResult) } });
if (fixed.status === 'plan') return result('blocked', { blocked_reason: reasonOf(fixed) || 'coder returned a plan instead of a change', remaining: { findings: openItems(checkerResult) } });
const check2 = await checkerFlow(2);
if (check2.failed) return result('agent_failed', { agent: check2.failed, remaining: { findings: openItems(checkerResult) } });
checkerResult = check2.checker;
checkerTestCommit = check2.testCommit;
if (checkerResult.verdict === 'approve' && openItems(checkerResult).length === 0 && checkerResult.tests_passed === true) return await finish('approved');
return await finish('changes_remaining', { remaining: { findings: openItems(checkerResult) } });
