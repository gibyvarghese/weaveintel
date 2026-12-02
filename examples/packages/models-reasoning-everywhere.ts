/**
 * Example: one agent loop, every model family — typed reasoning, signed replay, and the agent part of a profile.
 *
 * What it shows:
 * 1. Each provider declares, as data on its model rows, how a model behaves as an agent (`profile.agentic`):
 *    native or prompted tools, parallel calls, forced choice, how thinking is controlled, and whether earlier
 *    reasoning must go back (`signed`), must not (`drop`), or there is none.
 * 2. A tool loop with thinking on: the assistant turn carries `reasoning` (the parts the last reply returned), and
 *    each provider puts them back the way its API needs — Anthropic thinking blocks before `tool_use`, the OpenAI
 *    Responses API's encrypted reasoning items before the function call, Gemini's thought signature on the same
 *    functionCall part, Bedrock `reasoningContent` at the front of the turn. Parts from another provider are dropped.
 * 3. Open-weight reasoners that write `<think>...</think>` into their text: `splitThinkTags` and the streaming
 *    `createThinkTagFilter` move it out; the OpenAI-compatible adapter, Ollama and llama.cpp do this themselves and
 *    never send that thinking back.
 * 4. The conformance probe's agent cases measure the agent part of a connection (here against a stand-in model).
 *
 * Reach for it when an agent must run on whichever model a tenant picked, with thinking on, and not break on the
 * second tool step.
 *
 * Run: npx tsx examples/packages/models-reasoning-everywhere.ts   (in memory, no keys, no network)
 */
import assert from 'node:assert/strict';
import {
  agenticOf,
  createThinkTagFilter,
  probeModelProfile,
  replayableReasoning,
  splitThinkTags,
  weaveCapabilities,
  weaveContext,
  type Model,
  type ModelResponse,
  type ReasoningPart,
} from '@weaveintel/core';
import { anthropicCapabilityProfile, buildAnthropicMessages } from '@weaveintel/provider-anthropic';
import { buildResponsesInput, openaiCapabilityProfile } from '@weaveintel/provider-openai';
import { googleCapabilityProfile, googleChatBody, geminiThinkingConfig, resolveGeminiMetadata } from '@weaveintel/provider-google';
import { bedrockAdapter, describeBedrockModel, profileOfModel, type AdapterCall } from '@weaveintel/provider-registry';
import { ollamaCapabilityProfile, ollamaThink, OLLAMA_MODEL_METADATA } from '@weaveintel/provider-ollama';
import { llamacppCapabilityProfile } from '@weaveintel/provider-llamacpp';

// ── 1. The agent part of each model, declared as data ─────────────────────────
const claude = agenticOf(anthropicCapabilityProfile('claude-sonnet-4-6'));
assert.equal(claude.toolCalling, 'native');
assert.equal(claude.reasoningReplay, 'signed'); // thinking blocks must go back unchanged
assert.equal(agenticOf(anthropicCapabilityProfile('claude-opus-5-5')).forcedToolChoice, false); // that model refuses forced tool choice

// Same OpenAI model, two APIs: Chat Completions returns no reasoning; the Responses API returns encrypted items.
assert.equal(openaiCapabilityProfile('gpt-5').agentic?.reasoningReplay, 'none');
assert.equal(openaiCapabilityProfile('gpt-5', 'responses').agentic?.reasoningReplay, 'signed');
assert.equal(googleCapabilityProfile('gemini-2.5-flash').agentic?.reasoningControl, 'budget');
assert.equal(ollamaCapabilityProfile('qwen3:8b').agentic?.reasoningReplay, 'drop');
// A GGUF on llama.cpp: only the host knows, so it says so in data.
assert.equal(llamacppCapabilityProfile({ agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'none', reasoningReplay: 'drop' } }).agentic?.toolCalling, 'native');
// An unknown model is the weakest agent: prompted tools, no replay.
assert.equal(agenticOf(anthropicCapabilityProfile('some-future-model')).toolCalling, 'prompted');

// Typed reasoning maps to each wire (here two of them, without sending anything).
assert.deepEqual(geminiThinkingConfig(resolveGeminiMetadata('gemini-2.5-flash'), { mode: 'off' }), { thinkingBudget: 0 });
assert.equal(ollamaThink(OLLAMA_MODEL_METADATA.find((r) => r.pattern.test('gpt-oss:20b'))!, { mode: 'on', effort: 'high' }), 'high');

// ── 2. A tool loop with thinking on: what goes back, and where ────────────────
const toolCalls = [{ id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' }];
const fromClaude: ReasoningPart[] = [{ provider: 'anthropic', model: 'claude-sonnet-4-6', kind: 'signed', text: 'Look it up.', signature: 'sig' }];
const fromOpenAI: ReasoningPart[] = [{ provider: 'openai', model: 'gpt-5', kind: 'encrypted', data: 'ENC', ref: 'rs_1' }];

// Anthropic: thinking first, then text, then tool_use. The OpenAI part is dropped.
const { messages: claudeTurns } = buildAnthropicMessages(
  [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'Checking.', toolCalls, reasoning: [...fromClaude, ...fromOpenAI] }],
  { modelId: 'claude-sonnet-4-6' },
);
const claudeAssistant = claudeTurns[1]!.content as Array<{ type: string }>;
assert.deepEqual(claudeAssistant.map((b) => b.type), ['thinking', 'text', 'tool_use']);

// OpenAI Responses: the encrypted reasoning item, then the function call it led to.
const { input } = buildResponsesInput([{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCalls, reasoning: [...fromOpenAI, ...fromClaude] }], 'gpt-5');
assert.deepEqual(input.map((i) => i['type'] ?? i['role']), ['user', 'reasoning', 'function_call']);

// Gemini: the thought signature rides on the same functionCall part.
const gemini = googleChatBody({
  messages: [{ role: 'user', content: 'q' }, { role: 'assistant', content: '', toolCalls, reasoning: [{ provider: 'google', model: 'gemini-2.5-flash', kind: 'signed', signature: 'G', ref: 'call_1' }] }],
}, 'gemini-2.5-flash');
const geminiParts = (gemini['contents'] as Array<{ parts: Array<Record<string, unknown>> }>)[1]!.parts;
assert.equal(geminiParts.find((p) => p['functionCall'])!['thoughtSignature'], 'G');

// Bedrock (Claude via Converse), through the adapter with an in-memory transport.
// Local helper, not from a package: a fake transport that records what would be sent and answers with signed reasoning.
const sent: Array<Record<string, unknown>> = [];
const converseReply = JSON.stringify({
  output: { message: { role: 'assistant', content: [{ reasoningContent: { reasoningText: { text: 'Plan.', signature: 'B' } } }, { toolUse: { toolUseId: 'tu_1', name: 'lookup', input: {} } }] } },
  stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
});
const call = {
  provider: { id: 'b', kind: 'bedrock', region: 'us-east-1', baseUrl: 'https://bedrock.example' },
  ctx: weaveContext(),
  transport: { send: async (r: { body?: string }) => { sent.push(JSON.parse(String(r.body))); return { status: 200, headers: new Headers(), text: converseReply }; }, open: async () => { throw new Error('not used'); } },
  optionalSecret: async (slot: string) => (slot === 'apiKey' ? 'example-key' : undefined),
  secret: async () => 'example-key',
} as unknown as AdapterCall;
const bedrockModel = { id: 'anthropic.claude-sonnet-4-5-v1:0', kind: 'chat' as const };
assert.equal(profileOfModel(describeBedrockModel(bedrockModel)).agentic?.reasoningReplay, 'signed'); // from BEDROCK_MODEL_PRESETS
const bedrock = bedrockAdapter();
const step1: ModelResponse = await bedrock.generate!(call, bedrockModel, { messages: [{ role: 'user', content: 'q' }], reasoning: { mode: 'on', budgetTokens: 2048 } });
assert.deepEqual(sent[0]!['additionalModelRequestFields'], { thinking: { type: 'enabled', budget_tokens: 2048 } });
await bedrock.generate!(call, bedrockModel, {
  messages: [
    { role: 'user', content: 'q' },
    { role: 'assistant', content: '', toolCalls: step1.toolCalls, reasoning: step1.reasoningParts },
    { role: 'tool', toolCallId: 'tu_1', content: 'x = 1' },
  ],
});
const bedrockAssistant = (sent[1]!['messages'] as Array<{ content: Array<Record<string, unknown>> }>)[1]!.content;
assert.ok(bedrockAssistant[0]!['reasoningContent'], 'reasoning goes back first in the turn');

// The rule underneath: only the same provider (and model, when named) gets its reasoning back, and only when signed.
assert.equal(replayableReasoning([...fromClaude, ...fromOpenAI], 'anthropic', 'claude-sonnet-4-6', 'signed').length, 1);
assert.equal(replayableReasoning(fromClaude, 'anthropic', 'claude-sonnet-4-6', 'drop').length, 0);

// ── 3. Inline <think> tags from open-weight reasoners ─────────────────────────
assert.deepEqual(splitThinkTags('<think>plan</think> Answer.'), { text: 'Answer.', thinking: 'plan' });
const filter = createThinkTagFilter();
let shown = '';
for (const piece of ['Hi <th', 'ink>quiet</th', 'ink> there']) shown += filter.push(piece).text;
shown += filter.flush().text;
assert.equal(shown, 'Hi there');

// ── 4. Measuring the agent part of a connection ───────────────────────────────
// Local helper, not from a package: a stand-in model that calls tools and signs its reasoning.
const standIn: Model = {
  info: { provider: 'stand-in', modelId: 'm', capabilities: new Set() },
  ...weaveCapabilities(),
  async generate(_ctx, req) {
    const base = { id: 'r', finishReason: 'stop' as const, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'm' };
    if (!req.tools?.length) return { ...base, content: req.responseFormat ? '{"answer":5}' : 'PONG' };
    const last = req.messages[req.messages.length - 1]!;
    if (last.role === 'tool') return { ...base, content: `It is ${String(last.content)}.` };
    if (/probe_alpha/.test(String(req.messages[0]!.content))) {
      return { ...base, content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'a', name: 'probe_alpha', arguments: '{}' }, { id: 'b', name: 'probe_beta', arguments: '{}' }] };
    }
    return { ...base, content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'c', name: 'probe_value', arguments: '{}' }], reasoningParts: [{ provider: 'stand-in', kind: 'signed', signature: 's' }] };
  },
};
const measured = await probeModelProfile(weaveContext(), { chat: standIn, declaredAgentic: { reasoningControl: 'adaptive' } });
assert.deepEqual(
  { tools: measured.profile.agentic?.toolCalling, parallel: measured.profile.agentic?.parallelToolCalls, forced: measured.profile.agentic?.forcedToolChoice, replay: measured.profile.agentic?.reasoningReplay },
  { tools: 'native', parallel: true, forced: true, replay: 'signed' },
);

console.log('models-reasoning-everywhere: all checks passed');
