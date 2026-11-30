/**
 * Example: Skill sessions — an agent that asks the person and waits for their confirmation (@weaveintel/agents)
 *
 * ─── What this shows ────────────────────────────────────────────────────────
 * `weaveSkillSession()` runs a skill (instructions + tools + model + thinking/planning options) as an agent, one
 * TURN per request, with its state in a store between turns. Each turn ends in exactly one outcome: an answer, a
 * question for the person (`ask_person`), a write waiting for their confirmation, completed, or failed.
 *
 * Here a scripted model (offline, no keys) plays a ticket skill across three "requests":
 *   1. the person says their laptop is broken → the agent plans, then asks which laptop (a choice of two);
 *   2. the person taps "ThinkPad" → the agent proposes `create_ticket`, which is held for confirmation;
 *   3. the person taps Confirm → exactly that call runs once, inside the host's confirm wrapper, and the agent says
 *      what was done. Tapping Confirm again is refused as stale: it never runs twice.
 * It also shows `requiresApproval` tools held by default, adaptive thinking passed through to the model, and
 * another person being unable to resume the run.
 *
 * ─── When to reach for it ───────────────────────────────────────────────────
 * Any chat-driven agent that must keep a person in the loop across HTTP requests: ask when unsure, never write on
 * words alone. Swap `createInMemorySkillRunStore()` for a store over your database (`save` = compare-and-set).
 *
 * Run: npx tsx examples/packages/agents-skill-session.ts
 */
import assert from 'node:assert/strict'
import { Capabilities, weaveContext, weaveTool, weaveToolRegistry, type Model, type ModelRequest, type ModelResponse } from '@weaveintel/core'
import { createInMemorySkillRunStore, weaveSkillSession } from '@weaveintel/agents'

type Turn = { text: string } | { call: string; args: Record<string, unknown> }

/** A scripted model: replays turns and records each request (stands in for a real provider). */
function scriptedModel(turns: Turn[]): Model & { requests: ModelRequest[] } {
  const caps = new Set([Capabilities.Chat, Capabilities.ToolCalling])
  const requests: ModelRequest[] = []
  let i = 0
  return {
    requests,
    info: { provider: 'script', modelId: 'script', capabilities: caps },
    capabilities: caps,
    hasCapability: (c) => caps.has(c),
    async generate(_ctx, req): Promise<ModelResponse> {
      requests.push(req)
      const t = turns[i++] ?? { text: '(end of script)' }
      const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
      if ('text' in t) return { id: `r${i}`, model: 'script', content: t.text, finishReason: 'stop', usage }
      return { id: `r${i}`, model: 'script', content: '', finishReason: 'tool_calls', usage, toolCalls: [{ id: `c${i}`, name: t.call, arguments: JSON.stringify(t.args) }] }
    },
  }
}

async function main(): Promise<void> {
  const ctx = weaveContext({})
  const created: unknown[] = []

  const tools = weaveToolRegistry()
  tools.register(weaveTool({
    name: 'create_ticket',
    description: 'Raise a ticket for a broken device.',
    parameters: { type: 'object', properties: { device: { type: 'string' }, summary: { type: 'string' } }, required: ['device', 'summary'] },
    requiresApproval: true, // held for the person's confirmation by default
    execute: async (args) => { created.push(args); return 'INC0042 created' },
  }))

  const model = scriptedModel([
    { call: 'plan', args: { steps: ['find out which laptop', 'raise the ticket'] } },
    { call: 'ask_person', args: { prompt: 'Which laptop is broken?', purpose: 'the device', answer: { type: 'choice', options: [{ id: 'mac', label: 'MacBook' }, { id: 'tp', label: 'ThinkPad' }] } } },
    { call: 'create_ticket', args: { device: 'ThinkPad', summary: 'Laptop will not start' } },
    { text: 'Done: I raised INC0042 for your ThinkPad.' },
  ])

  const confirmedDispatches: string[] = []
  const session = weaveSkillSession({
    spec: {
      name: 'broken-device',
      instructions: 'Help the person report a broken device.',
      model,
      tools,
      thinking: { mode: 'adaptive', effort: 'medium' },
      planning: true,
      confirmation: {
        // The host's evidence of the person's tap for ONE dispatch (e.g. a context its write path checks).
        wrap: async (evidence, run) => { confirmedDispatches.push(evidence.dispatchId); return run() },
      },
    },
    store: createInMemorySkillRunStore(),
  })

  // Request 1: a message. The agent plans, then asks.
  const q = await session.turn(ctx, { kind: 'message', owner: 'person-1', text: 'my laptop is broken' })
  assert.equal(q.kind, 'question')
  if (q.kind !== 'question') return
  assert.equal(q.question.prompt, 'Which laptop is broken?')
  assert.deepEqual(model.requests[0]!.metadata, { thinking: { type: 'adaptive' }, reasoningEffort: 'medium' })

  // Someone else cannot resume it.
  const intruder = await session.turn(ctx, { kind: 'answer', owner: 'person-2', runId: q.runId, pendingId: q.pendingId, digest: q.digest, answer: { kind: 'option', optionId: 'tp' } })
  assert.equal(intruder.kind, 'failed')

  // Request 2: the person's tap answers the question. The write is held.
  const c = await session.turn(ctx, { kind: 'answer', owner: 'person-1', runId: q.runId, pendingId: q.pendingId, digest: q.digest, answer: { kind: 'option', optionId: 'tp' } })
  assert.equal(c.kind, 'confirm')
  if (c.kind !== 'confirm') return
  assert.deepEqual(c.pending.args, { device: 'ThinkPad', summary: 'Laptop will not start' })
  assert.equal(created.length, 0, 'nothing is written before the tap')

  // Request 3: Confirm runs exactly that call, once.
  const tap = { kind: 'confirm', owner: 'person-1', runId: c.runId, pendingId: c.pending.id, digest: c.pending.digest, choice: 'run' } as const
  const done = await session.turn(ctx, tap)
  assert.equal(done.kind, 'answer')
  assert.deepEqual(created, [{ device: 'ThinkPad', summary: 'Laptop will not start' }])
  assert.equal(confirmedDispatches.length, 1)
  const again = await session.turn(ctx, tap)
  assert.equal(again.kind, 'failed')
  assert.equal(created.length, 1, 'a repeat tap acts once')

  console.log('question →', q.question.prompt)
  console.log('confirm  →', c.pending.title, c.pending.args)
  console.log('answer   →', 'text' in done ? done.text : '')
  console.log('repeat   →', 'code' in again ? again.code : '')
}

main().catch((err: unknown) => { console.error(err); process.exit(1) })
