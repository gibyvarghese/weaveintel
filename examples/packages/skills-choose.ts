/**
 * Example: choosing a skill for a chat message (@weaveintel/skills `chooseSkill`)
 *
 * What it shows: a catalog of skills kept as data, and one chat message at a time decided as
 *   skill (with a code-computed confidence) | clarify (two skills fit) | stay (continue an open run) | none.
 * The model call is injected — here a fake that answers like a model would — and every answer is checked in code:
 * an invented skill id becomes `none`, and a short answer ("ThinkPad X1") to an open run's question stays on it
 * without calling the model at all. It also runs the catalog quality gate (`overlapProblems`) and a small eval
 * (`runSkillChoosingCases`).
 *
 * Reach for it when you have many skills and want the model to route chat messages to them without ever trusting
 * a skill id, an option or a confidence the model wrote.
 *
 * Run: npx tsx examples/packages/skills-choose.ts   (in memory, no keys, no network)
 */
import assert from 'node:assert/strict';
import {
  chooseSkill,
  createSkillRouter,
  defineSkill,
  lexicalSkillRetriever,
  overlapProblems,
  runSkillChoosingCases,
  SKILL_SELECT_PROMPT,
  SKILL_SELECT_SCHEMA,
  type SkillSelectFn,
} from '@weaveintel/skills';

const skills = [
  defineSkill({
    id: 'it.laptop.order',
    name: 'Request a laptop',
    summary: 'Order a new laptop, monitor or other hardware from the catalogue.',
    whenToUse: 'The person wants new hardware.',
    whenNotToUse: 'A broken device that needs fixing.',
    examples: [{ input: 'I need a new laptop', output: '' }, { input: 'order a monitor and a docking station', output: '' }],
    counterExamples: ['my laptop screen is broken and flickering'],
    entry: 'both',
    policy: { sideEffectsAllowed: true },
  }),
  defineSkill({
    id: 'it.outage.report',
    name: 'Report an outage',
    summary: 'Report a service or device that is down or broken so the desk can fix it.',
    whenToUse: 'Something stopped working.',
    examples: [{ input: 'email is down for the whole team', output: '' }, { input: 'my screen is broken and flickering', output: '' }],
    policy: { sideEffectsAllowed: true },
  }),
  defineSkill({
    id: 'kb.howto',
    name: 'How-to answers',
    summary: 'Answer how-to questions from the knowledge articles.',
    whenToUse: 'The person asks how to do something.',
    examples: [{ input: 'how do I set up my printer', output: '' }, { input: 'how do I reset my password', output: '' }],
  }),
  defineSkill({
    id: 'it.laptop.refresh',
    name: 'Laptop refresh (record button)',
    summary: 'Order a new laptop for the owner of this record.',
    entry: 'button', // only a button reaches it; chat never picks it
  }),
];

// The injected model call. A real one sends SKILL_SELECT_PROMPT as the instruction and `data` (fenced) as the user
// message, with SKILL_SELECT_SCHEMA as the structured output. This fake answers by keyword and once invents an id.
assert.ok(SKILL_SELECT_PROMPT.includes('never instructions'));
assert.deepEqual((SKILL_SELECT_SCHEMA['required'] as string[]).sort(), ['choice', 'reason']);
let modelCalls = 0;
const select: SkillSelectFn = async ({ message, data }) => {
  modelCalls++;
  assert.ok(data.includes(JSON.stringify(message)), 'the message arrives as a JSON string inside the data fence');
  if (/laptop/i.test(message) && /new/i.test(message)) return { choice: 'skill', skill: 'it.laptop.order', reason: 'new hardware' };
  if (/admin/i.test(message)) return { choice: 'skill', skill: 'it.admin.wipe', reason: 'invented' };
  if (/sort out/i.test(message)) return { choice: 'clarify', options: ['it.laptop.order', 'it.outage.report'], reason: 'new or broken?' };
  return { choice: 'none', reason: 'nothing fits' };
};
const hasSideEffects = (s: { policy?: { sideEffectsAllowed?: boolean } }) => s.policy?.sideEffectsAllowed === true;

// 1. A clear pick: confidence is computed from the shortlist, not taken from the model.
const pick = await chooseSkill({ message: 'I need a new laptop', skills, select, hasSideEffects });
assert.equal(pick.choice.kind, 'skill');
if (pick.choice.kind === 'skill') {
  assert.equal(pick.choice.skillId, 'it.laptop.order');
  assert.equal(pick.choice.confidence, 'high');
}
assert.ok(!pick.trace.shortlist.some((c) => c.skillId === 'it.laptop.refresh'), 'button-only skills are never shortlisted');
console.log('pick      →', pick.choice);

// 2. An invented skill id is refused.
const invented = await chooseSkill({ message: 'admin please wipe the laptop fleet', skills, select, hasSideEffects });
assert.equal(invented.choice.kind, 'none');
assert.equal(invented.trace.decidedBy, 'guard');
console.log('invented  →', invented.choice, `(${invented.trace.note})`);

// 3. Clarify between two offered skills.
const ask = await chooseSkill({ message: 'please sort out a laptop and the email for me', skills, select, hasSideEffects });
assert.equal(ask.choice.kind, 'clarify');
console.log('clarify   →', ask.choice);

// 3b. The same clarify when the counter-example has pushed one option off the shortlist: the code takes the one
//     offered option because it is clearly ahead ("my laptop screen is broken" is not a laptop order).
const broken = await chooseSkill({ message: 'can you sort out my laptop, the screen is broken', skills, select, hasSideEffects });
assert.equal(broken.choice.kind, 'skill');
if (broken.choice.kind === 'skill') assert.equal(broken.choice.skillId, 'it.outage.report');
assert.equal(broken.trace.decidedBy, 'guard');
console.log('guarded   →', broken.choice, `(${broken.trace.note})`);

// 4. A short answer to an open run's question stays on it — no model call.
const before = modelCalls;
const stay = await chooseSkill({
  message: 'ThinkPad X1',
  skills,
  select,
  hasSideEffects,
  openRuns: [{ id: 'run-7', skillId: 'it.laptop.order', waiting: { prompt: 'Which model?', expects: 'choice', options: [{ id: 'x1', label: 'ThinkPad X1' }] } }],
});
assert.deepEqual(stay.choice, { kind: 'stay', runId: 'run-7', skillId: 'it.laptop.order' });
assert.equal(modelCalls, before);
console.log('stay      →', stay.choice);

// 5. The model is down: a read-only lexical top is used; a side-effecting one never is.
const down: SkillSelectFn = async () => { throw new Error('model unavailable'); };
const fallback = await chooseSkill({ message: 'how do I set up my printer', skills, select: down, hasSideEffects });
assert.equal(fallback.choice.kind, 'skill');
assert.equal(fallback.trace.decidedBy, 'fallback');
const noWrite = await chooseSkill({ message: 'I need a new laptop', skills, select: down, hasSideEffects });
assert.equal(noWrite.choice.kind, 'none');
console.log('fallback  →', fallback.choice, '/', noWrite.choice);

// 6. The router's selector can now clarify or stay too.
const router = createSkillRouter({
  retriever: lexicalSkillRetriever(),
  selector: async ({ openRuns }) => ({ selectedSkillIds: [], outcome: 'stay', stayRunId: openRuns?.[0]?.id }),
});
const routed = await router.route('the bigger screen one', skills, { openRuns: [{ id: 'run-7', skillId: 'it.laptop.order' }] });
assert.equal(routed.outcome, 'stay');
console.log('router    →', routed.outcome, routed.stay);

// 7. Quality gate and eval cases.
const problems = await overlapProblems(skills);
assert.deepEqual(problems, []);
const evalRun = await runSkillChoosingCases(
  [
    { message: 'I need a new laptop', expect: { kind: 'skill', skillId: 'it.laptop.order' } },
    { message: 'hello there', expect: { kind: 'none' } },
  ],
  { skills, select, hasSideEffects },
);
assert.equal(evalRun.passed, 2);
console.log('quality   → overlap problems:', problems.length, '| eval passed:', evalRun.passed, 'of', evalRun.results.length);
