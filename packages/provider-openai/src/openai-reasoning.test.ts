/**
 * Typed reasoning on the OpenAI wires: `reasoning_effort` and `parallel_tool_calls` on Chat Completions, and on the
 * Responses API the encrypted reasoning items coming back as parts and going back as input items before the
 * function calls they led to. Fake HTTP only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { weaveContext, type Message } from '@weaveintel/core';
import { weaveOpenAIModel } from './openai.js';
import { weaveOpenAIResponsesChatModel } from './openai-responses-chat.js';
import { openaiCapabilityProfile } from './openai-models.js';

vi.mock('./_fetch.js', () => ({
  openaiFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  openaiFetchStream: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  assertHttpsOrLoopback: async () => undefined,
}));

const ctx = weaveContext();
const sent: Array<{ url: string; body: Record<string, unknown> }> = [];

function fake(make: () => Response): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    sent.push({ url: String(url), body: JSON.parse(String((init as RequestInit).body)) });
    return make();
  });
}
const json = (v: unknown) => () => new Response(JSON.stringify(v), { status: 200, headers: { 'content-type': 'application/json' } });
afterEach(() => { vi.restoreAllMocks(); sent.length = 0; });

const chatReply = { id: 'c1', model: 'gpt-5', choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: {} };
const tools = [{ name: 'lookup', description: 'd', parameters: { type: 'object', properties: {} } }];

describe('Chat Completions', () => {
  it('maps typed reasoning to reasoning_effort and parallelToolCalls to parallel_tool_calls', async () => {
    fake(json(chatReply));
    const m = weaveOpenAIModel('gpt-5', { apiKey: 'k' });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on', effort: 'high' }, tools, parallelToolCalls: false });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'off' } });
    await weaveOpenAIModel('gpt-5.1', { apiKey: 'k' }).generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'off' } });
    expect(sent[0]!.body).toMatchObject({ reasoning_effort: 'high', parallel_tool_calls: false });
    expect(sent[1]!.body['reasoning_effort']).toBe('minimal');
    expect(sent[2]!.body['reasoning_effort']).toBe('none');
  });

  it('sends no effort to a model without reasoning, and the metadata hint still wins', async () => {
    fake(json(chatReply));
    await weaveOpenAIModel('gpt-4o', { apiKey: 'k' }).generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on', effort: 'high' } });
    await weaveOpenAIModel('gpt-5', { apiKey: 'k' }).generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on' }, metadata: { reasoningEffort: 'low' } });
    expect(sent[0]!.body['reasoning_effort']).toBeUndefined();
    expect(sent[1]!.body['reasoning_effort']).toBe('low');
  });
});

const responsesReply = {
  id: 'resp_1', model: 'gpt-5', status: 'completed', usage: { input_tokens: 4, output_tokens: 6, total_tokens: 10 },
  output: [
    { type: 'reasoning', id: 'rs_1', summary: [{ type: 'summary_text', text: 'Need a lookup.' }], encrypted_content: 'ENC-1' },
    { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
  ],
};

describe('Responses API chat model', () => {
  it('asks for encrypted reasoning, stateless, with effort and summary', async () => {
    fake(json(responsesReply));
    const m = weaveOpenAIResponsesChatModel('gpt-5', { apiKey: 'k' });
    const res = await m.generate(ctx, { messages: [{ role: 'system', content: 'Be brief.' }, { role: 'user', content: 'look x up' }], tools, reasoning: { mode: 'on', effort: 'medium', summary: true }, parallelToolCalls: true });
    expect(sent[0]!.url).toMatch(/\/responses$/);
    expect(sent[0]!.body).toMatchObject({
      store: false, include: ['reasoning.encrypted_content'], reasoning: { effort: 'medium', summary: 'auto' },
      instructions: 'Be brief.', parallel_tool_calls: true,
    });
    expect(res.toolCalls).toEqual([{ id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' }]);
    expect(res.reasoningParts).toEqual([{ provider: 'openai', model: 'gpt-5', kind: 'encrypted', data: 'ENC-1', ref: 'rs_1', text: 'Need a lookup.' }]);
  });

  it('a two-step tool loop replays the reasoning item before the function call, dropping other providers', async () => {
    fake(json(responsesReply));
    const m = weaveOpenAIResponsesChatModel('gpt-5', { apiKey: 'k' });
    const first = await m.generate(ctx, { messages: [{ role: 'user', content: 'look x up' }], tools });
    const history: Message[] = [
      { role: 'user', content: 'look x up' },
      { role: 'assistant', content: '', toolCalls: first.toolCalls, reasoning: [...first.reasoningParts!, { provider: 'anthropic', kind: 'signed', text: 't', signature: 's' }] },
      { role: 'tool', toolCallId: 'call_1', content: 'x = 1' },
    ];
    await m.generate(ctx, { messages: history, tools });
    expect(sent[1]!.body['input']).toEqual([
      { role: 'user', content: 'look x up' },
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC-1', summary: [{ type: 'summary_text', text: 'Need a lookup.' }] },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'x = 1' },
    ]);
  });

  it('a stream emits the encrypted part when the reasoning item is done', async () => {
    const events = [
      { type: 'response.output_item.done', item: responsesReply.output[0] },
      { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'call_1', name: 'lookup' } },
      { type: 'response.function_call_arguments.delta', delta: '{}' },
      { type: 'response.completed', response: { usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
    ];
    fake(() => new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const chunks = [];
    for await (const c of weaveOpenAIResponsesChatModel('gpt-5', { apiKey: 'k' }).stream!(ctx, { messages: [{ role: 'user', content: 'hi' }] })) chunks.push(c);
    expect(chunks.find((c) => c.reasoningPart)?.reasoningPart).toMatchObject({ kind: 'encrypted', data: 'ENC-1', ref: 'rs_1' });
    expect(chunks.find((c) => c.type === 'tool_call')?.toolCall).toMatchObject({ id: 'call_1', name: 'lookup' });
  });
});

describe('the agent part of each OpenAI row', () => {
  it('says replay is signed only on the Responses API', () => {
    expect(openaiCapabilityProfile('gpt-5').agentic).toMatchObject({ toolCalling: 'native', reasoningControl: 'effort', reasoningReplay: 'none' });
    expect(openaiCapabilityProfile('gpt-5', 'responses').agentic).toMatchObject({ reasoningReplay: 'signed' });
    expect(openaiCapabilityProfile('gpt-4o', 'responses').agentic).toMatchObject({ reasoningReplay: 'none', reasoningControl: 'none' });
  });
});
