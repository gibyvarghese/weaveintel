/**
 * Typed reasoning on the Gemini wire: `thinkingConfig` per model row, and thought signatures captured on the part
 * that carried them (above all the functionCall part) and sent back on that same part. Fake HTTP only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { weaveContext, type Message } from '@weaveintel/core';
import { weaveGoogleModel } from './google.js';
import { googleCapabilityProfile } from './google-format.js';
import { googleChatBody } from './registry-adapters.js';

vi.mock('./_fetch.js', () => ({
  googleFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  googleFetchStream: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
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

const reply = {
  responseId: 'r1',
  candidates: [{
    finishReason: 'STOP',
    content: { role: 'model', parts: [
      { text: 'Thinking about it.', thought: true },
      { functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'SIG-FC' },
      { functionCall: { name: 'lookup', args: { q: 'y' } } },
    ] },
  }],
  usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
};
const json = () => new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } });
const tools = [{ name: 'lookup', description: 'd', parameters: { type: 'object', properties: { q: { type: 'string' } } } }];

describe('thinkingConfig from request.reasoning', () => {
  it('maps a budget on 2.5 Flash, a level on 3 Pro, and off per row', async () => {
    fake(json);
    const ask = (id: string, reasoning: NonNullable<Parameters<ReturnType<typeof weaveGoogleModel>['generate']>[1]['reasoning']>) =>
      weaveGoogleModel(id, { apiKey: 'k' }).generate(ctx, { messages: [{ role: 'user', content: 'hi' }], reasoning });
    await ask('gemini-2.5-flash', { mode: 'on', budgetTokens: 2048, summary: true });
    await ask('gemini-2.5-flash', { mode: 'off' });
    await ask('gemini-2.5-pro', { mode: 'off' });
    await ask('gemini-2.5-flash', { mode: 'auto' });
    await ask('gemini-3-pro-preview', { mode: 'on', effort: 'medium' });
    await ask('gemini-3-pro-preview', { mode: 'off' });
    await ask('gemini-2.0-flash', { mode: 'on', effort: 'high' });
    const cfg = sent.map((b) => (b['generationConfig'] as Record<string, unknown> | undefined)?.['thinkingConfig']);
    expect(cfg).toEqual([
      { thinkingBudget: 2048, includeThoughts: true },
      { thinkingBudget: 0 },
      { thinkingBudget: 128 },
      { thinkingBudget: -1 },
      { thinkingLevel: 'high' },
      { thinkingLevel: 'low' },
      undefined,
    ]);
  });
});

describe('thought signatures', () => {
  it('come back as signed parts on the function call that carried them, and go back on the same part', async () => {
    fake(json);
    const m = weaveGoogleModel('gemini-3-pro-preview', { apiKey: 'k' });
    const first = await m.generate(ctx, { messages: [{ role: 'user', content: 'look up x and y' }], tools });
    expect(first.toolCalls).toEqual([
      { id: 'gemini-tool-0', name: 'lookup', arguments: '{"q":"x"}' },
      { id: 'gemini-tool-1', name: 'lookup', arguments: '{"q":"y"}' },
    ]);
    expect(first.reasoningParts).toEqual([
      { provider: 'google', model: 'gemini-3-pro-preview', kind: 'text', text: 'Thinking about it.' },
      { provider: 'google', model: 'gemini-3-pro-preview', kind: 'signed', signature: 'SIG-FC', ref: 'gemini-tool-0' },
    ]);

    const history: Message[] = [
      { role: 'user', content: 'look up x and y' },
      { role: 'assistant', content: '', toolCalls: first.toolCalls, reasoning: [...first.reasoningParts!, { provider: 'anthropic', kind: 'signed', signature: 'nope', ref: 'gemini-tool-1' }] },
      { role: 'tool', toolCallId: 'gemini-tool-0', name: 'lookup', content: '{"v":1}' },
      { role: 'tool', toolCallId: 'gemini-tool-1', name: 'lookup', content: '{"v":2}' },
    ];
    await m.generate(ctx, { messages: history, tools });
    const model = (sent[1]!['contents'] as Array<{ role: string; parts: Array<Record<string, unknown>> }>)[1]!;
    expect(model.role).toBe('model');
    expect(model.parts[0]).toEqual({ functionCall: { name: 'lookup', args: { q: 'x' } }, thoughtSignature: 'SIG-FC' });
    expect(model.parts[1]).toEqual({ functionCall: { name: 'lookup', args: { q: 'y' } } });
  });

  it('the registry body replays them too, under its own tool call ids', () => {
    const body = googleChatBody({
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'ok', toolCalls: [{ id: 'call_0_lookup', name: 'lookup', arguments: '{}' }], reasoning: [
          { provider: 'google', model: 'gemini-2.5-flash', kind: 'signed', signature: 'S1', ref: 'call_0_lookup' },
          { provider: 'google', model: 'gemini-2.5-flash', kind: 'signed', signature: 'S-TEXT' },
          { provider: 'google', model: 'gemini-2.5-pro', kind: 'signed', signature: 'OTHER', ref: 'call_0_lookup' },
        ] },
      ],
    }, 'gemini-2.5-flash');
    const parts = (body['contents'] as Array<{ parts: Array<Record<string, unknown>> }>)[1]!.parts;
    expect(parts).toEqual([{ text: 'ok', thoughtSignature: 'S-TEXT' }, { functionCall: { name: 'lookup', args: {} }, thoughtSignature: 'S1' }]);
  });

  it('a stream emits a signed part right after the function call it belongs to', async () => {
    fake(() => new Response(`data: ${JSON.stringify(reply)}\n\n`, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const chunks = [];
    for await (const c of weaveGoogleModel('gemini-3-pro-preview', { apiKey: 'k' }).stream!(ctx, { messages: [{ role: 'user', content: 'hi' }], tools })) chunks.push(c);
    const i = chunks.findIndex((c) => c.reasoningPart);
    expect(chunks[i - 1]!.toolCall).toMatchObject({ id: 'gemini-tool-0' });
    expect(chunks[i]!.reasoningPart).toMatchObject({ kind: 'signed', signature: 'SIG-FC', ref: 'gemini-tool-0' });
  });
});

describe('the agent part of each Gemini row', () => {
  it('declares signed replay on thinking models only', () => {
    expect(googleCapabilityProfile('gemini-2.5-flash').agentic).toMatchObject({ toolCalling: 'native', reasoningControl: 'budget', reasoningReplay: 'signed' });
    expect(googleCapabilityProfile('gemini-3-pro-preview').agentic).toMatchObject({ reasoningControl: 'always' });
    expect(googleCapabilityProfile('gemini-2.0-flash').agentic).toMatchObject({ reasoningReplay: 'none' });
  });
});
