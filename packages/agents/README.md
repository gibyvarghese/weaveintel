# @weaveintel/agents

**A tool-calling agent loop: give a model some tools and a goal, and it reasons, calls tools, checks its own work, and returns an answer.**

## Why it exists

A language model on its own can only talk — it can't look anything up or take an action. An agent is the model plus a set of tools and a loop: it reads the question, decides "I should search the web," calls that tool, reads the result, and keeps going until it has a real answer. Think of a capable assistant who doesn't just tell you what they think — they pick up the phone, open the spreadsheet, and come back with the finished result. This package is that loop, plus the extras that make it trustworthy: a supervisor that hands work to specialist workers, a self-critique pass, a rubric verifier, and an ensemble that runs several agents and reconciles their answers.

## When to reach for it

Reach for `@weaveintel/agents` when you want a single request answered start-to-finish in one process — a chat turn, a batch job, a scripted task. If instead you need agents that stay alive for days, wake on a schedule, and handle a mailbox of async messages, use `@weaveintel/live-agents`. If you want a fixed, auditable sequence of steps rather than a model deciding what to do next, use `@weaveintel/workflows`.

## How to use it

```ts
import { weaveAgent } from '@weaveintel/agents';
import { weaveContext, weaveRuntime } from '@weaveintel/core';

const agent = weaveAgent({
  model,                       // any @weaveintel/core Model
  tools: toolRegistry,         // optional ToolRegistry
  systemPrompt: 'You are a helpful assistant.',
  maxSteps: 10,
  name: 'my-agent',
});

const ctx = weaveContext({ runtime: weaveRuntime() });
const result = await agent.run(ctx, {
  messages: [{ role: 'user', content: 'What is 3 + 4?' }],
});

console.log(result.status); // 'completed' | 'failed' | 'needs_approval' | ...
console.log(result.output); // final text
```

Pre-composed patterns live under the `/recipes` subpath:

```ts
import { createGovernedAssistant } from '@weaveintel/agents/recipes';
```

## Skill sessions

A **skill** is instructions + tools + a model (+ thinking, planning, reflection, verification). `weaveSkillSession`
runs it as an agent that keeps a **person in the loop across HTTP requests**: it asks when it is unsure and never
writes until the person taps Confirm. Each `turn()` loads the run, applies the person's message, answer or tap, runs
`weaveAgent`, and ends in exactly one outcome:

| Outcome | Run status | Meaning |
|---|---|---|
| `answer` | `working` | The agent replied; the run stays open for the next message. |
| `question` | `input_required` | The agent called `ask_person` (a choice of 2–4, yes/no, date, date-time, number, text, record). |
| `confirm` | `confirm_required` | A write is held: the exact tool + arguments, a sha-256 digest, the owner, an expiry. |
| `completed` | `completed` | Handed to another skill (`handoff`), or `completeOnAnswer`. |
| `failed` | unchanged or `failed` | `not_found`, `busy`, `stale`, `conflict`, `invalid_answer`, `max_steps`, `guardrail_denied`, `error`. |

```ts
import { weaveSkillSession, createInMemorySkillRunStore } from '@weaveintel/agents';

const session = weaveSkillSession({
  spec: {
    name: 'broken-device',
    instructions: 'Help the person report a broken device.',
    model,                                   // any weaveIntel Model
    tools,                                   // a ToolRegistry, read live (find_tools may add to it)
    thinking: { mode: 'adaptive', effort: 'medium' },
    planning: true,                          // adds a `plan` tool; the plan is kept on the run
    reflect: { maxRevisions: 1 },            // passed to weaveAgent, like verify / contextManagement
    handoffTargets: ['billing'],
    confirmation: {
      // before: hold before running (default: tool.schema.requiresApproval === true)
      after: ({ output }) => output.content === 'NOT_RUN_UNTIL_CONFIRMED',   // your "needs confirmation" signal
      wrap: (evidence, run) => withYourConfirmation(evidence, run),         // marks ONE confirmed dispatch
    },
  },
  store: createInMemorySkillRunStore(),      // or your own SkillRunStore
});

// The person's identity always comes from YOUR session, never from the message.
const q = await session.turn(ctx, { kind: 'message', owner: userId, text: 'my laptop is broken' });
if (q.kind === 'question') {
  // later request: the answer names the pending id and digest; it is consumed once
  await session.turn(ctx, { kind: 'answer', owner: userId, runId: q.runId, pendingId: q.pendingId, digest: q.digest,
    answer: { kind: 'option', optionId: 'tp' } });   // or { kind: 'text' }, { kind: 'declined' }, { kind: 'dismissed' }
}
// a confirm outcome is resumed with { kind: 'confirm', …, pendingId, digest, choice: 'run' | 'change' | 'decline', note? }
```

**The rules it keeps.** Another person's run is `not_found`. A resume must name the pending id and digest, and is
consumed atomically (compare-and-set on `version`), so a repeat tap acts once. Only an explicit `run` for the exact
digest, before expiry, runs a write; a `run` with a note is a change, and a plain message while a write waits is a
change request (words are never a yes). A declined, changed, expired, held or refused write is never reported to the
model as done. A message while a question waits is the typed answer. `ask_person` refuses prompts that ask for a
password, key, token or code.

**Thinking** is passed provider-neutrally through `weaveAgent`'s new `modelOptions` (sent on every model call):
`thinking: { mode: 'adaptive' }` → `metadata.thinking = { type: 'adaptive' }` (Anthropic), `effort` →
`metadata.reasoningEffort` (OpenAI), `{ mode: 'budget', budgetTokens }` → `{ type: 'enabled', budget_tokens }`, with
`maxTokens` raised to fit.

**The store port** is three calls; implement `save` as `UPDATE … WHERE id = $id AND version = $expected`:

```ts
interface SkillRunStore {
  get(runId: string): Promise<SkillRun | undefined>;
  create(run: SkillRun): Promise<boolean>;                 // false when the id is taken
  save(run: SkillRun, expectedVersion: number): Promise<boolean>;
}
```

A `SkillRun` is plain JSON: owner, skill, status, messages (no system prompt), seen values (what the person said and,
via `spec.seen`, what tools revealed), the one pending item, the plan, a short lease, and `version`.

Runnable: `npx tsx examples/packages/agents-skill-session.ts`.

## What's in the box

| Export | What it does |
|---|---|
| `weaveAgent` | The core loop. Enters supervisor mode when you pass `workers`. |
| `weaveSupervisor` | Named alias for `weaveAgent({ workers: [...] })`. |
| `weaveEnsemble` | Runs N agents and reconciles them via a resolver. |
| `createVoteResolver` / `createJudgeResolver` / `createArbiterResolver` | Majority vote, rubric-scored, or model-synthesised conflict resolution. |
| `createSelfCritic` / `createRubricCritic` | Critics for the built-in reflection (self-critique) loop. |
| `weaveRubricVerifier` | Verify-then-regenerate gate on the final output. |
| `buildSupervisorUtilityTools`, `buildDatetimeTool`, `mathEvalTool`, `unitConvertTool` | Pure, deterministic helper tools (date/time, arithmetic, unit conversion). |
| `runEvalPipeline` | Multi-tier evaluation pipeline (schema → reflect → verify → ensemble). |
| `createMemoryToolSet` / `createGraphMemoryToolSet` | Portable memory and knowledge-graph tools an agent can call. |
| `InMemoryCheckpointStore`, `createSQLiteCheckpointStore`, `resumeFromCheckpoint` | Save a run mid-flight and resume it later. |
| `createHumanTaskInterruptHandler` | Pause for human approval (human-in-the-loop). |
| `buildHandoffTools`, `weaveA2AWorker`, `weaveA2ASupervisor` | Agent-to-agent handoff and delegation. |
| `createAgentPlanCache` | Reuse structured plan templates across similar runs. |
| `weaveSwarm`, `validateSwarmDefinition`, `estimateSwarm`, `createInMemorySwarmRunStore`, `markSwarmInterrupted` | A group of agents on one task, from a definition that is plain data: plan, fan out, join, check, with hard limits, stop and resume. Also at `@weaveintel/agents/swarm`. |
| `weaveSkillSession`, `createInMemorySkillRunStore`, `thinkingModelOptions` | Run a skill as an agent across requests: each turn ends in one outcome (answer, question, confirm, completed, failed); state saved with compare-and-set. See **Skill sessions**. |
| `createAskPersonTool`, `answerToText`, `createHandoffTool`, `createPendingToolCall`, `confirmDecision`, `runConfirmedToolCall` | Interaction primitives: ask the person one typed question, hand over to an allowed target, hold a write as an exact call + digest, decide a tap, run a confirmed call once. |
| `EndTurnSignal`, `endTurnOf` | A tool that throws it ends the agent's turn (`status: 'needs_approval'`, `metadata.endTurn`), with every tool call still answered. |
| `@weaveintel/agents/recipes` | Pre-wired assistants — governed, approval-driven, ACL-aware RAG, multi-tenant, eval-routed, and more. |

## License

MIT.
