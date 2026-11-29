// SPDX-License-Identifier: MIT
/**
 * Typed reasoning through the registry adapters, against a fake transport (nothing leaves the process):
 * Bedrock Converse thinking with signed `reasoningContent` round-tripped in front of `toolUse`, and the
 * OpenAI-compatible family reading `reasoning_content` and inline `<think>` as readable parts that are never sent
 * back, plus `reasoning_effort` and `parallel_tool_calls` where the quirks allow.
 */
import { describe, expect, it } from 'vitest';
import { weaveContext, type Message } from '@weaveintel/core';
import { bedrockAdapter, describeBedrockModel } from './adapters/bedrock/bedrock.js';
import { encodeEventStreamMessage } from './adapters/bedrock/event-stream.js';
import { openAICompatibleAdapter } from './adapters/openai-compatible.js';
import { profileOfModel } from './profile.js';
import type { AdapterCall, ModelDescription, ProviderDescription, WireRequest } from './types.js';

type Json = Record<string, unknown>;

function fakeCall(provider: ProviderDescription, reply: () => string | Uint8Array[]): { call: AdapterCall; sent: Json[] } {
  const sent: Json[] = [];
  const record = (r: WireRequest): void => { sent.push(JSON.parse(String(r.body))); };
  const call: AdapterCall = {
    provider,
    ctx: weaveContext(),
    tokens: { get: () => undefined, set: () => undefined } as unknown as AdapterCall['tokens'],
    transport: {
      async send(r) { record(r); return { status: 200, headers: new Headers(), text: reply() as string }; },
      async open(r) {
        record(r);
        const out = reply();
        const chunks = typeof out === 'string' ? [new TextEncoder().encode(out)] : out;
        const body = new ReadableStream<Uint8Array>({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } });
        return { status: 200, headers: new Headers(), body, text: async () => '' };
      },
    },
    secret: async () => 'k',
    optionalSecret: async (slot) => (slot === 'apiKey' ? 'k' : undefined),
    protect: () => undefined,
    checkEndpoint: async () => undefined,
  };
  return { call, sent };
}

const BEDROCK: ProviderDescription = { id: 'b', kind: 'bedrock', region: 'us-east-1', baseUrl: 'https://bedrock.test', secrets: { apiKey: 'v' } };
const CLAUDE: ModelDescription = { id: 'us.anthropic.claude-sonnet-4-5-20250929-v1:0', kind: 'chat', capabilities: ['tools'] };
const tools = [{ name: 'lookup', description: 'd', parameters: { type: 'object', properties: {} } }];

const converseReply = JSON.stringify({
  output: { message: { role: 'assistant', content: [
    { reasoningContent: { reasoningText: { text: 'Look it up.', signature: 'SIG-B' } } },
    { reasoningContent: { redactedContent: 'UkVEQUNURUQ=' } },
    { toolUse: { toolUseId: 'tu_1', name: 'lookup', input: {} } },
  ] } },
  stopReason: 'tool_use',
  usage: { inputTokens: 3, outputTokens: 4, totalTokens: 7 },
});

describe('Bedrock Converse reasoning', () => {
  it('sends a thinking budget in additionalModelRequestFields and keeps maxTokens above it', async () => {
    const { call, sent } = fakeCall(BEDROCK, () => converseReply);
    await bedrockAdapter().generate!(call, CLAUDE, { messages: [{ role: 'user', content: 'hi' }], maxTokens: 1000, reasoning: { mode: 'on', budgetTokens: 4096 } });
    expect(sent[0]!['additionalModelRequestFields']).toEqual({ thinking: { type: 'enabled', budget_tokens: 4096 } });
    expect((sent[0]!['inferenceConfig'] as Json)['maxTokens']).toBeGreaterThan(4096);
  });

  it('sends adaptive thinking to a newer Claude, and nothing to a model with no reasoning row', async () => {
    const { call, sent } = fakeCall(BEDROCK, () => converseReply);
    await bedrockAdapter().generate!(call, { id: 'anthropic.claude-opus-4-6-v1', kind: 'chat' }, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'auto' } });
    await bedrockAdapter().generate!(call, { id: 'amazon.nova-pro-v1:0', kind: 'chat' }, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on' } });
    expect(sent[0]!['additionalModelRequestFields']).toEqual({ thinking: { type: 'adaptive' } });
    expect(sent[1]!['additionalModelRequestFields']).toBeUndefined();
  });

  it('returns signed and redacted parts and replays them first in the assistant turn, dropping others', async () => {
    const { call, sent } = fakeCall(BEDROCK, () => converseReply);
    const adapter = bedrockAdapter();
    const first = await adapter.generate!(call, CLAUDE, { messages: [{ role: 'user', content: 'q' }], tools, reasoning: { mode: 'on' } });
    expect(first.reasoningParts).toEqual([
      { provider: 'bedrock', model: CLAUDE.id, kind: 'signed', text: 'Look it up.', signature: 'SIG-B' },
      { provider: 'bedrock', model: CLAUDE.id, kind: 'redacted', data: 'UkVEQUNURUQ=' },
    ]);
    const history: Message[] = [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'Checking.', toolCalls: first.toolCalls, reasoning: [...first.reasoningParts!, { provider: 'anthropic', kind: 'signed', text: 'x', signature: 'y' }] },
      { role: 'tool', toolCallId: 'tu_1', content: 'done' },
    ];
    await adapter.generate!(call, CLAUDE, { messages: history, tools, reasoning: { mode: 'on' } });
    const assistant = (sent[1]!['messages'] as Array<{ role: string; content: Json[] }>)[1]!;
    expect(assistant.content).toEqual([
      { reasoningContent: { reasoningText: { text: 'Look it up.', signature: 'SIG-B' } } },
      { reasoningContent: { redactedContent: 'UkVEQUNURUQ=' } },
      { text: 'Checking.' },
      { toolUse: { toolUseId: 'tu_1', name: 'lookup', input: {} } },
    ]);
  });

  it('a stream emits one signed part when the reasoning block stops', async () => {
    const ev = (type: string, payload: Json) => encodeEventStreamMessage({ ':event-type': type, ':message-type': 'event', ':content-type': 'application/json' }, new TextEncoder().encode(JSON.stringify(payload)));
    const { call } = fakeCall(BEDROCK, () => [
      ev('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'Think ' } } }),
      ev('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { text: 'more.' } } }),
      ev('contentBlockDelta', { contentBlockIndex: 0, delta: { reasoningContent: { signature: 'SIG-S' } } }),
      ev('contentBlockStop', { contentBlockIndex: 0 }),
      ev('messageStop', { stopReason: 'end_turn' }),
    ]);
    const parts = [];
    for await (const c of bedrockAdapter().stream!(call, CLAUDE, { messages: [{ role: 'user', content: 'hi' }] })) if (c.reasoningPart) parts.push(c.reasoningPart);
    expect(parts).toEqual([{ provider: 'bedrock', model: CLAUDE.id, kind: 'signed', text: 'Think more.', signature: 'SIG-S' }]);
  });

  it('fills the agent part from the presets as data; a host row wins', () => {
    expect(profileOfModel(describeBedrockModel(CLAUDE)).agentic).toMatchObject({ toolCalling: 'native', reasoningControl: 'budget', reasoningReplay: 'signed' });
    const own: ModelDescription = { ...CLAUDE, agentic: { toolCalling: 'prompted', structured: 'prompted', reasoningControl: 'none', reasoningReplay: 'none' } };
    expect(describeBedrockModel(own).agentic?.toolCalling).toBe('prompted');
  });
});

const COMPAT: ProviderDescription = { id: 'v', kind: 'openai-compatible', baseUrl: 'https://compat.test/v1', secrets: { apiKey: 'v' } };
const R1: ModelDescription = { id: 'reasoner', kind: 'chat', capabilities: ['tools'] };
const chat = (message: Json) => () => JSON.stringify({ id: 'c', model: 'reasoner', choices: [{ message, finish_reason: 'stop' }], usage: {} });

describe('OpenAI-compatible reasoning', () => {
  it('moves inline <think> out of the content into a text part tagged with the adapter kind', async () => {
    const { call } = fakeCall(COMPAT, chat({ content: '<think>plan it</think>\n\nThe answer.' }));
    const res = await openAICompatibleAdapter().generate!(call, R1, { messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('The answer.');
    expect(res.reasoning).toBe('plan it');
    expect(res.reasoningParts).toEqual([{ provider: 'openai-compatible', model: 'reasoner', kind: 'text', text: 'plan it' }]);
  });

  it('reads reasoning_content, and never sends any reasoning back', async () => {
    const { call, sent } = fakeCall(COMPAT, chat({ content: 'ok', reasoning_content: 'thought' }));
    const adapter = openAICompatibleAdapter();
    const first = await adapter.generate!(call, R1, { messages: [{ role: 'user', content: 'hi' }] });
    expect(first.reasoningParts?.[0]).toMatchObject({ kind: 'text', text: 'thought' });
    await adapter.generate!(call, R1, { messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok', reasoning: first.reasoningParts }, { role: 'user', content: 'again' }] });
    expect(JSON.stringify(sent[1])).not.toContain('thought');
  });

  it('sends reasoning_effort only when the quirks allow and the row takes effort; parallel_tool_calls unless refused', async () => {
    const { call, sent } = fakeCall({ ...COMPAT, quirks: { reasoningEffort: true } }, chat({ content: 'ok' }));
    const adapter = openAICompatibleAdapter();
    await adapter.generate!(call, R1, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on', effort: 'low' }, tools, parallelToolCalls: false });
    await adapter.generate!(call, { ...R1, reasoning: { style: 'budget' } }, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on', effort: 'low' } });
    const plain = fakeCall({ ...COMPAT, quirks: { parallelToolCalls: false } }, chat({ content: 'ok' }));
    await adapter.generate!(plain.call, R1, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on' }, tools, parallelToolCalls: false });
    expect(sent[0]).toMatchObject({ reasoning_effort: 'low', parallel_tool_calls: false });
    expect(sent[1]!['reasoning_effort']).toBeUndefined();
    expect(plain.sent[0]!['reasoning_effort']).toBeUndefined();
    expect(plain.sent[0]!['parallel_tool_calls']).toBeUndefined();
  });

  it('a stream strips <think> cut across pieces and ends with one text part', async () => {
    const sse = ['<thi', 'nk>step', '</think>Hello'].map((c) => `data: ${JSON.stringify({ choices: [{ delta: { content: c } }] })}\n\n`).join('') + 'data: [DONE]\n\n';
    const { call } = fakeCall(COMPAT, () => sse);
    let text = '';
    let part;
    for await (const c of openAICompatibleAdapter().stream!(call, R1, { messages: [{ role: 'user', content: 'hi' }] })) {
      if (c.type === 'text') text += c.text;
      if (c.reasoningPart) part = c.reasoningPart;
    }
    expect(text).toBe('Hello');
    expect(part).toEqual({ provider: 'openai-compatible', model: 'reasoner', kind: 'text', text: 'step' });
  });
});
