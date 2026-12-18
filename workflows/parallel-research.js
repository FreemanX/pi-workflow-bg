// parallel-research: N research agents in parallel (one per question), then one synthesis
// agent that combines their results into a single answer with sources.
// Purpose: answer several research questions concurrently and combine them.
// Setup: read-only; these runs may share your cwd. No worktree needed.
// Args: questions (array, REQUIRED): array of { role?, question } or strings; must be non-empty.
//   synthesisRole (string, optional): role for the synthesis agent.
// Returns: { answer, sources, parts }.
// Example: workflow_bg({ template: "parallel-research", args: { questions: [{ role: "code-search", question: "<q>" }] }, checkin_seconds: 600 })
// FLOW-BEGIN
// parallel-research: N questions at once, then one synthesis
// Legend: +--+ step  < > decision  parallel fork/join
//
//   questions[] of {role?,question}/str (or JSON)
//   (+ synthesisRole?; role?=code-search)
//         |
//         v
//   < valid questions? >--- no (bad/empty) ---> throw
//         | yes
//         v
//         +--------------------------------+   parallel
//         v                                v
//   +----------------------+    +----------------------+
//   | 1 research 1         |    | 1 research N         |
//   |   answer + sources   |    |   answer + sources   |
//   +----------------------+    +----------------------+
//         |                                |
//         +---------------+----------------+   join
//                         | parts[]
//                         v
//   +--------------------------------+
//   | 2 synthesis [synthesisRole?]   |
//   |   one answer + sources         |
//   +--------------------------------+
//         |
//         v
//   < synthesis null? >--- yes ---> return failed (sources [], parts)
//         | no
//         v
//   return { answer, sources, parts }
// FLOW-END
export const meta = {
  name: 'parallel-research',
  description: 'Research several questions in parallel, then synthesize one answer with sources; each question must need real digging, not a known-file lookup.',
  args: {
    questions: { description: 'array of { role?, question } or strings', required: true, type: 'array' },
    synthesisRole: { description: 'role for the synthesis agent', type: 'string' },
  },
};
let questions = args.questions;
if (typeof questions === 'string') {
  try {
    questions = JSON.parse(questions);
  } catch (err) {
    throw new Error('parallel-research: questions must be an array of { role?, question } or strings');
  }
}
if (!Array.isArray(questions) || questions.length === 0) {
  throw new Error('parallel-research: questions must be a non-empty array of { role?, question } or strings');
}
const parts = await parallel(questions.map((q, i) => () => {
  const item = typeof q === 'string' ? { question: q } : q;
  const question = item !== null && typeof item === 'object' ? item.question : undefined;
  if (typeof question !== 'string' || !question.trim()) throw new Error('parallel-research: question ' + (i + 1) + ' must have a question string');
  const opts = { label: 'research ' + (i + 1) };
  if (item.role !== undefined) opts.role = item.role;
  else opts.role = 'code-search';
  return agent('Research question: ' + question + '\nAnswer the question with sources for every claim.', opts);
}));
phase('synthesis');
const synthesisOpts = { label: 'synthesis' };
if (args.synthesisRole !== undefined) synthesisOpts.role = args.synthesisRole;
const combined = await agent(
  'Combine these research results into one answer with sources. Research results:\n' + JSON.stringify(parts),
  { ...synthesisOpts, schema: { type: 'object', properties: { answer: { type: 'string' }, sources: { type: 'array', items: { type: 'string' } } }, required: ['answer', 'sources'] } },
);
if (combined === null) return { answer: 'synthesis failed: see failedAgents', sources: [], parts };
return { answer: combined.answer, sources: combined.sources, parts };
