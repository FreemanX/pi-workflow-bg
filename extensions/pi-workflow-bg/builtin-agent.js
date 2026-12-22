// pi-workflow-bg built-in single-agent template: the one execution path behind
// workflow_bg({ agent: {...} }). It is NOT listed in the template catalog (it lives beside
// index.ts, not in the workflows/ directory). workflow_bg runs it with args = the agent
// object, so a single-agent call goes through the same engine path as every other run.
export const meta = {
  name: 'builtin-agent',
  description: 'Run a single agent without a script (the workflow_bg agent call shape).',
  args: { prompt: 'the task prompt for the agent', role: 'optional role name', model: 'optional provider-qualified model', effort: 'optional thinking level', sessionKey: 'optional session key for follow-ups', timeoutSeconds: 'optional per-agent wall-clock limit in seconds', label: 'optional display label' },
};
const opts = { label: args.label || args.role || 'agent' };
for (const key of ['role', 'model', 'effort', 'sessionKey', 'timeoutSeconds']) {
  if (args[key] !== undefined) opts[key] = args[key];
}
return await agent(args.prompt, opts);
