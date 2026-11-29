/**
 * Reasoning on llama-server: `reasoning_format` and the off switch on the request, `reasoning_content` and inline
 * `<think>` moved out of the text into one readable part. Fake HTTP only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { weaveContext } from '@weaveintel/core';
import { llamacppCapabilityProfile, weaveLlamaCppModel } from './llamacpp.js';

vi.mock('./_fetch.js', () => ({
  llamacppFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  llamacppFetchStream: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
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
const reply = (message: Record<string, unknown>) => () => new Response(JSON.stringify({ id: 'x', choices: [{ message, finish_reason: 'stop' }], usage: {} }), { status: 200 });

describe('llama-server reasoning', () => {
  it('asks for reasoning_format, and turns thinking off through the template', async () => {
    fake(reply({ content: 'ok' }));
    const m = weaveLlamaCppModel('local');
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'on' } });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning: { mode: 'off' } });
    await m.generate(ctx, { messages: [{ role: 'user', content: 'hi' }] });
    expect(sent[0]!['reasoning_format']).toBe('deepseek');
    expect(sent[1]!['chat_template_kwargs']).toEqual({ enable_thinking: false });
    expect(sent[2]!['reasoning_format']).toBeUndefined();
  });

  it('reads reasoning_content and strips inline thinking, including a template-opened block', async () => {
    fake(reply({ content: '<think>a</think> Answer', reasoning_content: 'r' }));
    const res = await weaveLlamaCppModel('local').generate(ctx, { messages: [{ role: 'user', content: 'hi' }] });
    expect(res.content).toBe('Answer');
    expect(res.reasoningParts).toEqual([{ provider: 'llamacpp', model: 'local', kind: 'text', text: 'r\n\na' }]);

    vi.restoreAllMocks();
    fake(reply({ content: 'plan</think>Done' }));
    const res2 = await weaveLlamaCppModel('local', { thinkOpensImplicitly: true }).generate(ctx, { messages: [{ role: 'user', content: 'hi' }] });
    expect(res2.content).toBe('Done');
    expect(res2.reasoning).toBe('plan');
  });

  it('a stream keeps thinking out of the text', async () => {
    const sse = ['<think>x', '</think>Hey'].map((c, i) => `data: ${JSON.stringify({ choices: [{ delta: { content: c }, ...(i === 1 ? { finish_reason: 'stop' } : {}) }] })}\n\n`).join('');
    fake(() => new Response(sse, { status: 200 }));
    let text = '';
    let part;
    for await (const c of weaveLlamaCppModel('local').stream!(ctx, { messages: [{ role: 'user', content: 'hi' }] })) {
      if (c.type === 'text') text += c.text;
      if (c.reasoningPart) part = c.reasoningPart;
    }
    expect(text).toBe('Hey');
    expect(part).toMatchObject({ kind: 'text', text: 'x' });
  });

  it('takes the agent part from the host', () => {
    expect(llamacppCapabilityProfile().agentic).toBeUndefined();
    expect(llamacppCapabilityProfile({ agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'none', reasoningReplay: 'drop', inlineThinkTags: true } }).agentic?.reasoningReplay).toBe('drop');
  });
});
