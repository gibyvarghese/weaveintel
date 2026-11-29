/**
 * Example: One skill on any model — adapting to what a model can do (@weaveintel/agents + core, skills, extraction, routing)
 *
 * ─── What this shows ────────────────────────────────────────────────────────
 * Models differ: some call tools natively, some only when the tools are described in the prompt; some can be held
 * to a JSON schema, some only to "some JSON"; some sign their reasoning and need it back, some must never get it
 * back; some put `<think>` in the text; some take one tool call per step. A model's capability profile says which
 * (`profile.agentic`), and the runtime adapts to it so the same skill runs everywhere:
 *
 *   1. `adaptModelForAgent(model, profile)` — here a model with NO native tools: the tools go into the prompt, its
 *      fenced JSON reply becomes a normal tool call (checked against the tool's schema, one repair), tool results
 *      go back as text. A skill session with `profile` uses it automatically, caps the tools offered directly at
 *      the profile's `toolBudget` (the rest behind `find_tools` via `deferTools`) and plans by default for a model
 *      that cannot be asked to think.
 *   2. One call per step: a model that returns two calls when it may make one keeps only the first.
 *   3. `skillSelectorFromModel` + `chooseSkill({ profile })` (@weaveintel/skills): the selector call downgrades
 *      its JSON schema to what the model supports; an answer it still cannot read becomes a clarify between the
 *      code-ranked top two — never a guess.
 *   4. `resolveValueTool({ profile })` (@weaveintel/extraction): loose arguments from a prompted model are read.
 *   5. Routing by agent minimums (@weaveintel/routing): `needs.agentic` skips models whose profile lacks them; the
 *      seed name lists give way to profile data.
 *   6. `structuredFallbackRequest` / `jsonFromText` (@weaveintel/core): the structured fallback on its own.
 *
 * ─── When to reach for it ───────────────────────────────────────────────────
 * Whenever a skill or agent may run on more than one provider or on an open-weight model. Record (or measure) a
 * profile per model; never branch on a model's name.
 *
 * Run: npx tsx examples/packages/agents-any-model.ts
 */
import assert from 'node:assert/strict'
import {
  Capabilities, jsonFromText, structuredFallbackRequest, textOnlyProfile, weaveContext, weaveTool, weaveToolRegistry,
  type ModelCapabilityProfile, type Model, type ModelRequest, type ModelResponse,
} from '@weaveintel/core'
import { adaptModelForAgent, createInMemorySkillRunStore, weaveSkillSession, type ModelAdaptEvent } from '@weaveintel/agents'
import { chooseSkill, defineSkill, skillSelectorFromModel } from '@weaveintel/skills'
import { resolveValueTool } from '@weaveintel/extraction'
import { createRuleRouter, getModelCapabilityFlags } from '@weaveintel/routing'
import { createDeferredToolRegistry } from '@weaveintel/tools'

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }
const caps = new Set([Capabilities.Chat])

/** A model that answers from a function of the request, and records every request (stands in for a provider). */
function fakeModel(answer: (req: ModelRequest) => Partial<ModelResponse>): Model & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = []
  return {
    requests,
    info: { provider: 'open', modelId: 'plain-7b', capabilities: caps },
    capabilities: caps,
    hasCapability: (c) => caps.has(c),
    async generate(_ctx, req): Promise<ModelResponse> {
      requests.push(req)
      return { id: `r${requests.length}`, model: 'plain-7b', content: '', finishReason: 'stop', usage, ...answer(req) }
    },
  }
}

/** An open-weight model served without tool support: prompted tools, prompted JSON, no thinking control. */
const PLAIN: ModelCapabilityProfile = textOnlyProfile({
  contextTokens: 32_000,
  agentic: { toolCalling: 'prompted', structured: 'prompted', reasoningControl: 'none', reasoningReplay: 'none', inlineThinkTags: true, toolBudget: 3 },
})

const text = (m: ModelRequest['messages'][number]): string => (typeof m.content === 'string' ? m.content : '')

async function main(): Promise<void> {
  const ctx = weaveContext({})

  // ── 1. A skill session on a model with no native tools ─────────────────────
  const writes: unknown[] = []
  const tools = weaveToolRegistry()
  tools.register(weaveTool({ name: 'lookup_laptop', description: 'Find a laptop by model.', parameters: { type: 'object', properties: { model: { type: 'string' } }, required: ['model'] }, execute: async () => 'Found LAP-7 (ThinkPad X1)' }))
  tools.register(weaveTool({ name: 'create_ticket', description: 'Raise a ticket. Writes.', parameters: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] }, requiresApproval: true, execute: async (a) => { writes.push(a); return 'INC0042 created' } }))
  for (const n of ['set_priority', 'add_watcher', 'attach_file']) tools.register(weaveTool({ name: n, description: `Ticket helper: ${n}.`, parameters: { type: 'object' }, execute: async () => 'ok' }))

  const plain = fakeModel((req) => {
    // The tools arrive in the prompt, never as native definitions.
    assert.equal(req.tools, undefined)
    const said = req.messages.map(text).join('\n')
    const call = (tool: string, args: object) => ({ content: `<think>next step</think>\n\`\`\`json\n${JSON.stringify({ tool, arguments: args })}\n\`\`\`` })
    if (said.includes('Done:')) return { content: '```json\n{"answer":"Raised INC0042 for your ThinkPad."}\n```' }
    if (said.includes('Result of lookup_laptop')) return call('create_ticket', { title: 'Broken ThinkPad' })
    if (said.includes('they chose')) return call('lookup_laptop', { model: 'ThinkPad' })
    if (said.includes('Result of plan')) return call('ask_person', { prompt: 'Which laptop?', purpose: 'device', answer: { type: 'choice', options: [{ id: 'a', label: 'MacBook' }, { id: 'b', label: 'ThinkPad' }] } })
    return call('plan', { steps: ['ask which laptop', 'look it up', 'raise the ticket'] })
  })

  const deferredAt: number[] = []
  const session = weaveSkillSession({
    spec: {
      name: 'raise-ticket', instructions: 'Help the person raise a ticket.', model: plain, tools, profile: PLAIN,
      thinking: { mode: 'adaptive' }, // dropped for this model: it cannot be asked to think
      deferTools: (allowed, directLimit) => { deferredAt.push(directLimit); return createDeferredToolRegistry(allowed, { directLimit, alwaysLoaded: ['lookup_laptop', 'create_ticket'] }) },
    },
    store: createInMemorySkillRunStore(),
  })
  const q = await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'my laptop is broken' })
  assert.equal(q.kind, 'question')
  if (q.kind !== 'question') return
  assert.equal(deferredAt[0], 3, 'the direct tool limit is the profile budget')
  const firstPrompt = text(plain.requests[0]!.messages[0]!)
  assert.match(firstPrompt, /- find_tools:/, 'beyond the budget, the rest are behind find_tools')
  assert.match(firstPrompt, /- plan:/, 'planning is on by default for a model with no thinking control')
  assert.equal(plain.requests[0]!.reasoning, undefined)

  const c = await session.turn(ctx, { kind: 'answer', owner: 'ann', runId: q.runId, pendingId: q.pendingId, digest: q.digest, answer: { kind: 'option', optionId: 'b' } })
  assert.equal(c.kind, 'confirm')
  if (c.kind !== 'confirm') return
  assert.deepEqual(c.pending.args, { title: 'Broken ThinkPad' })
  assert.deepEqual(writes, [])
  const done = await session.turn(ctx, { kind: 'confirm', owner: 'ann', runId: c.runId, pendingId: c.pending.id, digest: c.pending.digest, choice: 'run' })
  assert.deepEqual(done, { kind: 'answer', runId: c.runId, text: 'Raised INC0042 for your ThinkPad.' })
  assert.deepEqual(writes, [{ title: 'Broken ThinkPad' }])
  console.log('1. prompted tools: question -> confirm -> answer, one write')

  // ── 2. One tool call per step ──────────────────────────────────────────────
  const events: ModelAdaptEvent[] = []
  const eager = fakeModel(() => ({ finishReason: 'tool_calls', toolCalls: [{ id: 'a', name: 'lookup_laptop', arguments: '{"model":"X1"}' }, { id: 'b', name: 'create_ticket', arguments: '{"title":"?"}' }] }))
  const single = adaptModelForAgent(eager, textOnlyProfile({ agentic: { toolCalling: 'native', parallelToolCalls: false, structured: 'json_schema', reasoningControl: 'effort', reasoningReplay: 'drop' } }), { onAdapt: (e) => events.push(e) })
  const res = await single.generate(ctx, { messages: [{ role: 'user', content: 'go' }], tools: tools.toDefinitions() })
  assert.deepEqual(res.toolCalls?.map((t) => t.name), ['lookup_laptop'])
  assert.equal(eager.requests[0]!.parallelToolCalls, false)
  assert.deepEqual(events, [{ kind: 'tool_calls_dropped', kept: 'lookup_laptop', dropped: ['create_ticket'] }])
  console.log('2. one call per step: the second call was dropped and reported')

  // ── 3. Choosing a skill with a weak selector model: never a guess ─────────
  const skills = [
    defineSkill({ id: 'printer', name: 'Printer help', summary: 'Set up printers.', purpose: 'Set up and fix printers.', examples: [{ input: 'how do I set up my printer', output: '' }] }),
    defineSkill({ id: 'wifi', name: 'Wifi help', summary: 'Wifi and network printers.', purpose: 'Set up wifi and network printers.', examples: [{ input: 'how do I set up the wifi printer', output: '' }] }),
  ]
  const vague = fakeModel(() => ({ content: 'probably the printer one?' }))
  const choice = await chooseSkill({ message: 'how do I set up my printer', skills, select: skillSelectorFromModel(vague, { profile: PLAIN }), profile: PLAIN })
  assert.equal(choice.choice.kind, 'clarify')
  assert.equal(vague.requests.length, 2, 'one repair round-trip')
  assert.equal(vague.requests[0]!.responseFormat, undefined, 'a prompted model is asked for a fenced block, not a schema')
  console.log(`3. chooseSkill: unreadable twice -> clarify (${choice.choice.kind === 'clarify' ? choice.choice.question : ''})`)

  // ── 4. Resolving values from loose arguments ──────────────────────────────
  const resolve = resolveValueTool({
    now: () => Date.parse('2026-11-29T10:00:00Z'), zoneOf: () => 'UTC', recordPortsFor: () => undefined,
    choicesOf: async () => [{ value: '1', label: 'Critical', synonyms: ['P1'] }, { value: '2', label: 'High' }],
    profile: PLAIN,
  })
  const r = await resolve.invoke(ctx, { name: 'resolve_value', arguments: { kind: 'Choice', table: 'incident', field: 'priority', text: 'p1' } })
  assert.match(String(r.content), /^Use 1 \(Critical\)/)
  console.log('4. resolve_value read {kind: "Choice", text: "p1"} from a prompted model')

  // ── 5. Routing by agent minimums, from profiles ───────────────────────────
  const strong = textOnlyProfile({ toolUse: true, structuredOutput: true, agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'adaptive', reasoningReplay: 'signed', toolBudget: 40 } })
  const router = createRuleRouter({
    targets: [
      { key: 'open-7b', providerId: 'local', modelId: 'plain-7b', kind: 'chat', enabled: true, profile: PLAIN },
      { key: 'hosted', providerId: 'cloud', modelId: 'big', kind: 'chat', enabled: true, profile: strong },
    ],
    rules: [{ key: 'agent', purpose: 'agent', needs: { agentic: { toolCalling: 'native', reasoning: true } }, steps: [{ targetKey: 'open-7b', order: 1 }, { targetKey: 'hosted', order: 2 }] }],
  })
  const plan = router.plan({ purpose: 'agent' })
  assert.equal(plan.chosen, 'hosted')
  assert.equal(plan.candidates[0]!.dropped, 'agentic_shortfall')
  assert.equal(getModelCapabilityFlags('plain-7b', PLAIN).supports_thinking, 0)
  assert.equal(getModelCapabilityFlags('big', strong).supports_thinking, 1, 'a name no list knows: the profile answers')
  console.log(`5. routing: ${plan.explanation}`)

  // ── 6. The structured fallback on its own ─────────────────────────────────
  const down = structuredFallbackRequest({ messages: [{ role: 'user', content: 'pick' }], responseFormat: { type: 'json_schema', name: 'pick', schema: { type: 'object', properties: { n: { type: 'number' } } } } }, 'json_object')
  assert.deepEqual(down.responseFormat, { type: 'json_object' })
  assert.deepEqual(jsonFromText('Here you go: ```json\n{"n": 3}\n```'), { ok: true, value: { n: 3 } })
  console.log('6. structured fallback: json_schema -> json_object + schema in the prompt; JSON read out of text')
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
