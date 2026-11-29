/**
 * Typed reasoning on the Anthropic wire: the request mapping, signed thinking coming back as parts (whole and
 * streamed), the replay order a tool loop with thinking needs, and the parallel-tool switch. Fake HTTP only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { weaveContext, type Message } from '@weaveintel/core';
import { weaveAnthropicModel } from './anthropic.js';
import { anthropicCapabilityProfile, buildAnthropicMessages } from './anthropic-format.js';

vi.mock('./_fetch.js', () => ({
  anthropicFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  anthropicFetchStream: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  assertHttpsOrLoopback: async () => undefined,
}));

const ctx = weaveContext({});
const sent: Array<Record<string, unknown>> = [];

function fakeJson(response: unknown): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String((init as RequestInit).body)));
    return new Response(JSON.stringify(response), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

function fakeSse(events: unknown[]): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String((init as RequestInit).body)));
    const text = events.map((e) => `event: ${(e as { type: string }).type}\ndata: ${JSON.stringify(e)}\n\n`).join('');
    return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  });
}

afterEach(() => { vi.restoreAllMocks(); sent.length = 0; });

const toolReply = {
  id: 'msg_1', model: 'claude-sonnet-4-6', stop_reason: 'tool_use', usage: { input_tokens: 5, output_tokens: 5 },
  content: [
    { type: 'thinking', thinking: 'I should look it up.', signature: 'sig-1' },
    { type: 'redacted_thinking', data: 'opaque-1' },
    { type: 'tool_use', id: 'tu_1', name: 'lookup', input: { q: 'x' } },
  ],
};

describe('request.reasoning on the Anthropic wire', () => {
  it('auto on an adaptive model sends thinking adaptive and effort in output_config', async () => {
    fakeJson(toolReply);
    const m = weaveAnthropicModel('claude-sonnet-4-6', { apiKey: 'k' });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'auto', effort: 'high', summary: true } });
    expect(sent[0]!['thinking']).toEqual({ type: 'adaptive', display: 'summarized' });
    expect(sent[0]!['output_config']).toEqual({ effort: 'high' });
  });

  it('on with a budget on a budget-only model sends enabled + budget_tokens and keeps max_tokens above it', async () => {
    fakeJson(toolReply);
    const m = weaveAnthropicModel('claude-haiku-4-5', { apiKey: 'k' });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], maxTokens: 2000, reasoning: { mode: 'on', budgetTokens: 4000 } });
    expect(sent[0]!['thinking']).toEqual({ type: 'enabled', budget_tokens: 4000 });
    expect(sent[0]!['max_tokens']).toBeGreaterThan(4000);
    expect(sent[0]!['output_config']).toBeUndefined();
  });

  it('off follows the row: disabled, between_tools, or lowest effort when it cannot be turned off', async () => {
    fakeJson(toolReply);
    const req = { messages: [{ role: 'user' as const, content: 'hi' }], reasoning: { mode: 'off' as const } };
    await weaveAnthropicModel('claude-sonnet-4-6', { apiKey: 'k' }).generate(ctx, req);
    await weaveAnthropicModel('claude-sonnet-5-5', { apiKey: 'k' }).generate(ctx, req);
    await weaveAnthropicModel('claude-opus-5-5', { apiKey: 'k' }).generate(ctx, req);
    expect(sent[0]!['thinking']).toEqual({ type: 'disabled' });
    expect(sent[1]!['thinking']).toEqual({ type: 'between_tools' });
    expect(sent[2]!['thinking']).toBeUndefined();
    expect(sent[2]!['output_config']).toEqual({ effort: 'low' });
  });

  it('the older metadata.thinking still wins', async () => {
    fakeJson(toolReply);
    const m = weaveAnthropicModel('claude-sonnet-4-6', { apiKey: 'k' });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'auto' }, metadata: { thinking: { type: 'enabled', budget_tokens: 2048 } } });
    expect(sent[0]!['thinking']).toEqual({ type: 'enabled', budget_tokens: 2048 });
  });

  it('parallelToolCalls false sets disable_parallel_tool_use on the tool choice', async () => {
    fakeJson(toolReply);
    const m = weaveAnthropicModel('claude-sonnet-4-6', { apiKey: 'k' });
    const tools = [{ name: 'lookup', description: 'd', parameters: { type: 'object', properties: {} } }];
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], tools, parallelToolCalls: false });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], tools, toolChoice: 'required', parallelToolCalls: false });
    expect(sent[0]!['tool_choice']).toEqual({ type: 'auto', disable_parallel_tool_use: true });
    expect(sent[1]!['tool_choice']).toEqual({ type: 'any', disable_parallel_tool_use: true });
  });
});

describe('reasoning coming back and going back', () => {
  it('returns signed and redacted parts tagged with the provider and the requested model', async () => {
    fakeJson(toolReply);
    const res = await weaveAnthropicModel('claude-sonnet-4-6', { apiKey: 'k' }).generate(ctx, { messages: [{ role: 'user', content: 'hi' }] });
    expect(res.reasoningParts).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-4-6', kind: 'signed', text: 'I should look it up.', signature: 'sig-1' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6', kind: 'redacted', data: 'opaque-1' },
    ]);
  });

  it('a two-step tool loop replays the thinking blocks unchanged BEFORE tool_use, dropping other providers', async () => {
    fakeJson(toolReply);
    const m = weaveAnthropicModel('claude-sonnet-4-6', { apiKey: 'k' });
    const first = await m.generate(ctx, { messages: [{ role: 'user', content: 'look x up' }], reasoning: { mode: 'auto' } });
    const history: Message[] = [
      { role: 'user', content: 'look x up' },
      {
        role: 'assistant', content: 'Checking.', toolCalls: first.toolCalls,
        reasoning: [...first.reasoningParts!, { provider: 'openai', kind: 'encrypted', data: 'nope' }, { provider: 'anthropic', model: 'claude-opus-4-6', kind: 'signed', text: 'other', signature: 'o' }],
      },
      { role: 'tool', toolCallId: 'tu_1', content: 'x = 1' },
    ];
    await m.generate(ctx, { messages: history, reasoning: { mode: 'auto' } });
    const assistant = (sent[1]!['messages'] as Array<{ role: string; content: Array<Record<string, unknown>> }>)[1]!;
    expect(assistant.content.map((b) => b['type'])).toEqual(['thinking', 'redacted_thinking', 'text', 'tool_use']);
    expect(assistant.content[0]).toEqual({ type: 'thinking', thinking: 'I should look it up.', signature: 'sig-1' });
    expect(assistant.content[1]).toEqual({ type: 'redacted_thinking', data: 'opaque-1' });
  });

  it('replays nothing for a model whose replay is not signed', () => {
    const { messages } = buildAnthropicMessages(
      [{ role: 'assistant', content: 'a', reasoning: [{ provider: 'anthropic', kind: 'signed', text: 't', signature: 's' }] }],
      { modelId: 'claude-sonnet-4-6', reasoningReplay: 'drop' },
    );
    expect(messages[0]!.content).toBe('a');
  });

  it('a stream emits one signed part when the thinking block stops, with the signature_delta folded in', async () => {
    fakeSse([
      { type: 'message_start', message: { usage: { input_tokens: 3 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'think.' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-stream' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { type: 'redacted_thinking', data: 'opaque-2' } },
      { type: 'content_block_stop', index: 1 },
      { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Done.' } },
      { type: 'content_block_stop', index: 2 },
      { type: 'message_stop' },
    ]);
    const parts = [];
    for await (const c of weaveAnthropicModel('claude-sonnet-4-6', { apiKey: 'k' }).stream!(ctx, { messages: [{ role: 'user', content: 'hi' }] })) {
      if (c.reasoningPart) parts.push(c.reasoningPart);
    }
    expect(parts).toEqual([
      { provider: 'anthropic', model: 'claude-sonnet-4-6', kind: 'signed', text: 'Let me think.', signature: 'sig-stream' },
      { provider: 'anthropic', model: 'claude-sonnet-4-6', kind: 'redacted', data: 'opaque-2' },
    ]);
  });
});

describe('the agent part of each Claude row', () => {
  it('is declared as data on the model rows', () => {
    expect(anthropicCapabilityProfile('claude-sonnet-4-6').agentic).toMatchObject({ toolCalling: 'native', reasoningControl: 'adaptive', reasoningReplay: 'signed', parallelToolCalls: true, forcedToolChoice: true });
    expect(anthropicCapabilityProfile('claude-opus-5-5').agentic).toMatchObject({ reasoningControl: 'always', forcedToolChoice: false });
    expect(anthropicCapabilityProfile('claude-haiku-4-5').agentic).toMatchObject({ reasoningControl: 'budget' });
    expect(anthropicCapabilityProfile('future-experimental').agentic).toBeUndefined();
  });
});
