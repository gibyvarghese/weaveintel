/**
 * Example: an agent that used its tools and then said nothing is asked once for its answer (@weaveintel/agents)
 *
 * ─── What this shows ────────────────────────────────────────────────────────
 * Some models end a turn with an EMPTY reply after calling tools. Claude Haiku 4.5 under a supervisor did it by writing
 * its whole answer into the private `think` tool and then stopping, so the run returned `output: ''`. Now:
 *   1. a run that has called tools and replies with no text is asked once more, in a new user message
 *      (`DEFAULT_EMPTY_REPLY_PROMPT`, or your own words in `emptyReplyPrompt`); the empty turn is not kept;
 *   2. it is asked at most `emptyReplyRetries` times (default 1; 0 keeps the empty reply), and only while a step
 *      remains, so an empty answer never becomes a step-limit failure;
 *   3. a supervisor's `think` tool says its notes are private and no longer echoes the thought back.
 * Scripted models stand in for a real provider: offline, no keys.
 *
 * ─── When to reach for it ───────────────────────────────────────────────────
 * Nothing to switch on: it is the default. Give `emptyReplyPrompt` to word the request in your product's voice, or
 * `emptyReplyRetries: 0` where an empty reply is a meaningful result for you.
 *
 * Run: npx tsx examples/packages/agents-empty-reply.ts
 */
import assert from 'node:assert/strict'
import { Capabilities, weaveContext, weaveTool, weaveToolRegistry, type Model, type ModelRequest, type ModelResponse } from '@weaveintel/core'
import { weaveAgent, DEFAULT_EMPTY_REPLY_PROMPT } from '@weaveintel/agents'

type Turn = { text: string } | { call: string; args: Record<string, unknown> }

/** A scripted model that replays turns and keeps every request it was sent. */
function scriptedModel(turns: Turn[]): Model & { requests: ModelRequest[] } {
  const caps = new Set([Capabilities.Chat, Capabilities.ToolCalling])
  const requests: ModelRequest[] = []
  let i = 0
  return {
    requests,
    info: { provider: 'script', modelId: 'scripted', capabilities: caps },
    capabilities: caps,
    hasCapability: (c) => caps.has(c),
    async generate(_ctx, req): Promise<ModelResponse> {
      requests.push({ ...req, messages: [...req.messages] })
      const t = turns[i++] ?? { text: '(no more turns)' }
      const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 }
      if ('text' in t) return { id: `r${i}`, model: 'scripted', content: t.text, finishReason: 'stop', usage }
      return { id: `r${i}`, model: 'scripted', content: '', finishReason: 'tool_calls', usage, toolCalls: [{ id: `c${i}`, name: t.call, arguments: JSON.stringify(t.args) }] }
    },
  }
}

const ctx = weaveContext({ userId: 'person-7' })
const question = { messages: [{ role: 'user' as const, content: 'What needs my attention?' }] }

// 1. A tool-using agent reads, replies with nothing, is asked once, and answers.
const tools = weaveToolRegistry()
tools.register(weaveTool({ name: 'my_work', description: 'The person’s open work.', parameters: { type: 'object', properties: {} }, riskLevel: 'read-only', execute: async () => 'INC-42 is breaching its SLA' }))
const agentModel = scriptedModel([{ call: 'my_work', args: {} }, { text: '' }, { text: 'INC-42 is breaching its SLA: look at it first.' }])
const answered = await weaveAgent({ model: agentModel, tools, maxSteps: 5 }).run(ctx, question)
assert.equal(answered.output, 'INC-42 is breaching its SLA: look at it first.')
const asked = agentModel.requests[2]!.messages
assert.deepEqual(asked.at(-1), { role: 'user', content: DEFAULT_EMPTY_REPLY_PROMPT })
assert.equal(asked.at(-2)?.role, 'tool') // the empty turn was not kept

// 2. Your own words, or no request at all.
const worded = scriptedModel([{ call: 'my_work', args: {} }, { text: '' }, { text: 'INC-42.' }])
await weaveAgent({ model: worded, tools, maxSteps: 5, emptyReplyPrompt: 'Please answer the person now.' }).run(ctx, question)
assert.deepEqual(worded.requests[2]!.messages.at(-1), { role: 'user', content: 'Please answer the person now.' })
const kept = await weaveAgent({ model: scriptedModel([{ call: 'my_work', args: {} }, { text: '' }]), tools, maxSteps: 5, emptyReplyRetries: 0 }).run(ctx, question)
assert.equal(kept.output, '')

// 3. A supervisor that answered inside `think`: the tool does not echo it back, and the run still gets its answer.
const thought = 'Seven open incidents; INC-42 is breaching.'
const lead = scriptedModel([{ call: 'think', args: { thought, reasoning_phase: 'synthesis' } }, { text: '' }, { text: 'You have seven open incidents; INC-42 is breaching.' }])
const researcher = { name: 'researcher', description: 'Finds facts in the workspace.', model: scriptedModel([{ text: 'nothing' }]) }
const supervised = await weaveAgent({ model: lead, workers: [researcher], maxSteps: 5 }).run(ctx, question)
const thinkResult = supervised.steps.find((s) => s.toolCall?.name === 'think')?.toolCall?.result ?? ''
assert.ok(!thinkResult.includes(thought), 'think does not echo the thought')
assert.match(thinkResult, /person has not seen it/)
assert.match(lead.requests[0]!.tools?.find((t) => t.name === 'think')?.description ?? '', /never write your answer here/)
assert.equal(supervised.output, 'You have seven open incidents; INC-42 is breaching.')

console.log('Answer after an empty reply:', answered.output)
console.log('Supervisor answer:', supervised.output)
console.log('Empty reply: OK')
