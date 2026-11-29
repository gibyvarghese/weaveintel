/**
 * Typed reasoning on Ollama's `/api/chat`: `think` per model row, `message.thinking` and inline `<think>` moved
 * into a readable part, and a model without tools surfacing a typed error. Fake HTTP only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UnsupportedContentError, weaveContext } from '@weaveintel/core';
import { ollamaCapabilityProfile, weaveOllamaModel } from './ollama.js';

vi.mock('./_fetch.js', () => ({
  ollamaFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  ollamaFetchStream: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  assertHttpsOrLoopback: async () => undefined,
}));

const ctx = weaveContext();
const sent: Array<Record<string, unknown>> = [];
afterEach(() => { vi.restoreAllMocks(); sent.length = 0; });

function fake(make: () => Response): void {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    sent.push(JSON.parse(String((init as RequestInit).body)));
    return make();
  });
}
const json = (v: unknown, status = 200) => () => new Response(JSON.stringify(v), { status, headers: { 'content-type': 'application/json' } });

describe('think and thinking', () => {
  it('sends think per row: a boolean, an effort word, or nothing', async () => {
    fake(json({ message: { content: 'ok' }, done: true }));
    await weaveOllamaModel('qwen3:8b').generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on' } });
    await weaveOllamaModel('qwen3:8b').generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'off' } });
    await weaveOllamaModel('gpt-oss:20b').generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on', effort: 'high' } });
    await weaveOllamaModel('llama3.1').generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on' } });
    expect(sent.map((b) => b['think'])).toEqual([true, false, 'high', undefined]);
  });

  it('reads message.thinking and strips inline <think> from the content', async () => {
    fake(json({ message: { content: '<think>inline plan</think>\nAnswer.', thinking: 'field plan' }, done: true }));
    const res = await weaveOllamaModel('deepseek-r1:7b').generate(ctx, { messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('Answer.');
    expect(res.reasoningParts).toEqual([{ provider: 'ollama', model: 'deepseek-r1:7b', kind: 'text', text: 'field plan\n\ninline plan' }]);
  });

  it('a stream keeps thinking out of the text and ends with one part', async () => {
    const lines = [
      { message: { thinking: 'a ' } },
      { message: { content: '<thi' } },
      { message: { content: 'nk>b</think>Hi' } },
      { message: { content: '' }, done: true, eval_count: 2 },
    ].map((l) => JSON.stringify(l)).join('\n');
    fake(() => new Response(lines, { status: 200 }));
    let text = '';
    let part;
    for await (const c of weaveOllamaModel('qwen3').stream!(ctx, { messages: [{ role: 'user', content: 'hi' }] })) {
      if (c.type === 'text') text += c.text;
      if (c.reasoningPart) part = c.reasoningPart;
    }
    expect(text).toBe('Hi');
    expect(part).toMatchObject({ kind: 'text', text: 'a b' });
  });
});

describe('a model without tools', () => {
  it('surfaces a typed UnsupportedContentError naming tools', async () => {
    fake(json({ error: 'registry.ollama.ai/library/gemma:2b does not support tools' }, 400));
    const tools = [{ name: 't', description: 'd', parameters: { type: 'object', properties: {} } }];
    const err = await weaveOllamaModel('gemma:2b').generate(ctx, { messages: [{ role: 'user', content: 'hi' }], tools }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnsupportedContentError);
    expect(err).toMatchObject({ code: 'UNSUPPORTED_CONTENT', capability: 'tools', modelId: 'gemma:2b' });
  });
});

describe('the agent part of each Ollama row', () => {
  it('is data on the rows', () => {
    expect(ollamaCapabilityProfile('qwen3:8b').agentic).toMatchObject({ toolCalling: 'native', reasoningReplay: 'drop', inlineThinkTags: true });
    expect(ollamaCapabilityProfile('deepseek-r1').agentic).toMatchObject({ toolCalling: 'prompted' });
    expect(ollamaCapabilityProfile('some-unknown-model').agentic).toBeUndefined();
  });
});
