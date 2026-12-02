import { describe, expect, it } from 'vitest';
import type { ExecutionContext, Model, ModelRequest, ModelResponse, StreamChunk, ToolDefinition } from '@weaveintel/core';
import { Capabilities, isStructuredAnswerError, weaveTool, weaveToolRegistry } from '@weaveintel/core';
import {
  adaptModelForAgent,
  adaptReasoningRequest,
  fitToContext,
  readPromptedReply,
  toolTurnsAsText,
  type ModelAdaptEvent,
} from './model-adapter.js';
import { weaveAgent } from './agent.js';
import { makeCtx } from './test-helpers.js';

const ctx = makeCtx();
const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const caps = new Set([Capabilities.Chat, Capabilities.ToolCalling]);

function replies(list: (Partial<ModelResponse> | string)[], stream?: StreamChunk[]): Model & { requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let i = 0;
  const m: Model & { requests: ModelRequest[] } = {
    requests,
    info: { provider: 'p', modelId: 'm', capabilities: caps },
    capabilities: caps,
    hasCapability: (id) => caps.has(id),
    async generate(_ctx: ExecutionContext, req: ModelRequest): Promise<ModelResponse> {
      requests.push(req);
      const r = list[i++] ?? '(end)';
      return { id: `r${i}`, model: 'm', content: '', finishReason: 'stop', usage, ...(typeof r === 'string' ? { content: r } : r) };
    },
  };
  if (stream) m.stream = (_ctx, req) => { requests.push(req); return (async function* () { yield* stream; })(); };
  return m;
}

const LOOKUP: ToolDefinition = { name: 'lookup', description: 'Look a thing up.', parameters: { type: 'object', properties: { q: { type: 'string' } }, required: ['q'], additionalProperties: false } };
const weak = (agentic: Record<string, unknown> = {}) => ({ agentic: { toolCalling: 'prompted' as const, structured: 'prompted' as const, reasoningControl: 'none' as const, reasoningReplay: 'none' as const, ...agentic } });

describe('readPromptedReply', () => {
  it('reads one call, checked against its schema', () => {
    expect(readPromptedReply('```json\n{"tool":"lookup","arguments":{"q":"x"}}\n```', [LOOKUP])).toEqual({ kind: 'call', name: 'lookup', args: { q: 'x' }, dropped: [] });
    expect(readPromptedReply('{"name":"lookup","args":"{\\"q\\":\\"y\\"}"}', [LOOKUP])).toMatchObject({ kind: 'call', args: { q: 'y' } });
  });
  it('keeps the first of several calls', () => {
    const r = readPromptedReply('```json\n[{"tool":"lookup","arguments":{"q":"a"}},{"tool":"lookup","arguments":{"q":"b"}}]\n```', [LOOKUP]);
    expect(r).toMatchObject({ kind: 'call', args: { q: 'a' }, dropped: ['lookup'] });
  });
  it('reads answers: plain words, an answer block, think tags removed', () => {
    expect(readPromptedReply('Hello there', [LOOKUP])).toEqual({ kind: 'answer', text: 'Hello there' });
    expect(readPromptedReply('```json\n{"answer":"Done."}\n```', [LOOKUP])).toEqual({ kind: 'answer', text: 'Done.' });
    expect(readPromptedReply('<think>hmm {"tool":"lookup"}</think>Hi', [LOOKUP])).toEqual({ kind: 'answer', text: 'Hi' });
  });
  it('says what is wrong with a bad call', () => {
    expect(readPromptedReply('```json\n{"tool":"lookup", \n```', [LOOKUP])).toMatchObject({ kind: 'invalid', problem: 'the block is not valid JSON' });
    expect(readPromptedReply('{"tool":"erase","arguments":{}}', [LOOKUP])).toMatchObject({ kind: 'invalid', problem: expect.stringContaining('no tool named "erase"') });
    expect(readPromptedReply('{"tool":"lookup","arguments":{"q":3}}', [LOOKUP])).toMatchObject({ kind: 'invalid', problem: expect.stringContaining('do not match its schema') });
  });
});

describe('prompted tools', () => {
  it('describes the tools, returns a normal tool call, and writes tool turns as text', async () => {
    const model = replies(['```json\n{"tool":"lookup","arguments":{"q":"x"}}\n```']);
    const m = adaptModelForAgent(model, weak());
    const res = await m.generate(ctx, {
      messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'lookup', arguments: '{"q":"a"}' }] }, { role: 'tool', toolCallId: 'c1', content: 'found A' }],
      tools: [LOOKUP], toolChoice: 'auto',
    });
    expect(res.finishReason).toBe('tool_calls');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls![0]).toMatchObject({ name: 'lookup', arguments: '{"q":"x"}' });
    const sent = model.requests[0]!;
    expect(sent.tools).toBeUndefined();
    expect(String(sent.messages[0]!.content)).toContain('- lookup: Look a thing up.');
    expect(sent.messages.map((x) => x.role)).toEqual(['system', 'user', 'assistant', 'user']);
    expect(String(sent.messages[3]!.content)).toBe('Result of lookup:\nfound A');
  });

  it('repairs once, then asks the person rather than invent a call', async () => {
    const events: ModelAdaptEvent[] = [];
    const model = replies(['{"tool":"lookup","arguments":{}}', '{"tool":"lookup","arguments":{"q":7}}']);
    const res = await adaptModelForAgent(model, weak(), { onAdapt: (e) => events.push(e) }).generate(ctx, { messages: [{ role: 'user', content: 'x' }], tools: [LOOKUP] });
    expect(res.toolCalls).toBeUndefined();
    expect(res.content).toMatch(/Could you tell me/);
    expect(model.requests).toHaveLength(2);
    expect(String(model.requests[1]!.messages.at(-1)!.content)).toMatch(/cannot be used/);
    expect(events.map((e) => e.kind)).toEqual(['prompted_tool_repair', 'prompted_tool_unusable']);
  });

  it('treats a model with no tools at all, asked for tools, as prompted', async () => {
    const model = replies(['plain answer']);
    const res = await adaptModelForAgent(model, weak({ toolCalling: 'none' })).generate(ctx, { messages: [{ role: 'user', content: 'x' }], tools: [LOOKUP] });
    expect(res.content).toBe('plain answer');
    expect(model.requests[0]!.tools).toBeUndefined();
  });

  it('runs a whole agent loop on a prompted model', async () => {
    const tools = weaveToolRegistry();
    tools.register(weaveTool({ name: 'lookup', description: 'Look a thing up.', parameters: LOOKUP.parameters, execute: async () => 'it is 42' }));
    const model = replies(['```json\n{"tool":"lookup","arguments":{"q":"answer"}}\n```', 'The answer is 42.']);
    const result = await weaveAgent({ model: adaptModelForAgent(model, weak()), tools }).run(ctx, { messages: [{ role: 'user', content: 'what is it?' }] });
    expect(result.output).toBe('The answer is 42.');
    expect(String(model.requests[1]!.messages.at(-1)!.content)).toContain('it is 42');
  });
});

describe('one call per step', () => {
  it('asks for one call and keeps only the first', async () => {
    const events: ModelAdaptEvent[] = [];
    const model = replies([{ finishReason: 'tool_calls', toolCalls: [{ id: 'a', name: 'lookup', arguments: '{}' }, { id: 'b', name: 'write', arguments: '{}' }] }]);
    const res = await adaptModelForAgent(model, { agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'none', reasoningReplay: 'none' } }, { onAdapt: (e) => events.push(e) })
      .generate(ctx, { messages: [{ role: 'user', content: 'x' }], tools: [LOOKUP] });
    expect(model.requests[0]!.parallelToolCalls).toBe(false);
    expect(res.toolCalls!.map((c) => c.id)).toEqual(['a']);
    expect(events).toEqual([{ kind: 'tool_calls_dropped', kept: 'lookup', dropped: ['write'] }]);
  });
});

describe('structured fallback', () => {
  const rf = { type: 'json_schema' as const, name: 'pick', schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] } };
  it('downgrades, reads and validates, with one repair', async () => {
    const model = replies(['Sure: {"n":"one"}', '```json\n{"n":1}\n```']);
    const res = await adaptModelForAgent(model, { agentic: { toolCalling: 'native', structured: 'json_object', reasoningControl: 'none', reasoningReplay: 'none' } }).generate(ctx, { messages: [{ role: 'user', content: 'x' }], responseFormat: rf });
    expect(model.requests[0]!.responseFormat).toEqual({ type: 'json_object' });
    expect(res.content).toBe('{"n":1}');
    expect(res.usage.totalTokens).toBe(4);
  });
  it('throws a typed error when the repair is still invalid', async () => {
    const model = replies(['nope', 'still nope']);
    const err = await adaptModelForAgent(model, weak()).generate(ctx, { messages: [{ role: 'user', content: 'x' }], responseFormat: rf }).catch((e: unknown) => e);
    expect(isStructuredAnswerError(err)).toBe(true);
  });
});

describe('reasoning', () => {
  it('moves the request to what the control supports', () => {
    expect(adaptReasoningRequest({ mode: 'on', effort: 'high' }, 'none')).toBeUndefined();
    expect(adaptReasoningRequest({ mode: 'off' }, 'always')).toBeUndefined();
    expect(adaptReasoningRequest({ mode: 'on', effort: 'high' }, 'budget')).toEqual({ mode: 'on', effort: 'high', budgetTokens: 24576 });
    expect(adaptReasoningRequest({ mode: 'on', budgetTokens: 3000 }, 'effort')).toEqual({ mode: 'on', budgetTokens: 3000, effort: 'low' });
    expect(adaptReasoningRequest({ mode: 'auto' }, 'adaptive')).toEqual({ mode: 'auto' });
  });

  it('sends back only signed parts from this provider and model, and keeps none for drop', async () => {
    const parts = [{ provider: 'p', model: 'm', kind: 'signed' as const, signature: 's' }, { provider: 'other', kind: 'signed' as const, signature: 'o' }];
    const signed = replies([{ content: 'ok', reasoningParts: [parts[0]!] }]);
    const out = await adaptModelForAgent(signed, { agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'adaptive', reasoningReplay: 'signed' } })
      .generate(ctx, { messages: [{ role: 'assistant', content: '', reasoning: parts }, { role: 'user', content: 'x' }] });
    expect(signed.requests[0]!.messages[0]!.reasoning).toEqual([parts[0]]);
    expect(out.reasoningParts).toEqual([parts[0]]);

    const drop = replies([{ content: 'ok', reasoningParts: [{ provider: 'p', kind: 'encrypted', data: 'd' }] }]);
    const out2 = await adaptModelForAgent(drop, { agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'effort', reasoningReplay: 'drop' } })
      .generate(ctx, { messages: [{ role: 'assistant', content: '', reasoning: parts }, { role: 'user', content: 'x' }] });
    expect(drop.requests[0]!.messages[0]!.reasoning).toBeUndefined();
    expect(out2.reasoningParts).toBeUndefined();
  });

  it('strips inline <think> into the reasoning text', async () => {
    const res = await adaptModelForAgent(replies(['<think>let me see</think>Answer']), { agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'always', reasoningReplay: 'none', inlineThinkTags: true } })
      .generate(ctx, { messages: [{ role: 'user', content: 'x' }] });
    expect(res).toMatchObject({ content: 'Answer', reasoning: 'let me see' });
  });

  it('streams through for a native model, withholding parts it may not replay', async () => {
    const chunks: StreamChunk[] = [{ type: 'reasoning', reasoningPart: { provider: 'p', kind: 'encrypted', data: 'd' } }, { type: 'text', text: 'hi' }, { type: 'done' }];
    const m = adaptModelForAgent(replies([], chunks), { agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'effort', reasoningReplay: 'drop' } });
    const got: StreamChunk[] = [];
    for await (const c of m.stream!(ctx, { messages: [{ role: 'user', content: 'x' }] })) got.push(c);
    expect(got).toEqual([{ type: 'text', text: 'hi' }, { type: 'done' }]);
  });

  it('weaveAgent keeps reasoning parts on the assistant turns it appends', async () => {
    const tools = weaveToolRegistry();
    tools.register(weaveTool({ name: 'lookup', description: 'Look.', parameters: LOOKUP.parameters, execute: async () => 'ok' }));
    const part = { provider: 'p', model: 'm', kind: 'signed' as const, text: 't', signature: 'sig' };
    const model = replies([{ finishReason: 'tool_calls', toolCalls: [{ id: 'a', name: 'lookup', arguments: '{"q":"x"}' }], reasoningParts: [part] }, { content: 'done', reasoningParts: [part] }]);
    const result = await weaveAgent({ model, tools }).run(ctx, { messages: [{ role: 'user', content: 'go' }] });
    const turns = result.messages!.filter((m) => m.role === 'assistant');
    expect(turns.map((t) => t.reasoning)).toEqual([[part], [part]]);
    expect(model.requests[1]!.messages.find((m) => m.toolCalls)?.reasoning).toEqual([part]);
  });
});

describe('context', () => {
  it('leaves out whole old turns, never the system prompt or the latest message', () => {
    const big = 'x'.repeat(400);
    const msgs = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: big },
      { role: 'assistant' as const, content: '', toolCalls: [{ id: 'a', name: 'lookup', arguments: '{}' }] },
      { role: 'tool' as const, toolCallId: 'a', content: big },
      { role: 'user' as const, content: 'latest' },
    ];
    const r = fitToContext(msgs, 50);
    expect(r.dropped).toBe(3);
    expect(r.messages.map((m) => m.role)).toEqual(['system', 'system', 'user']);
    expect(fitToContext(msgs, 10_000).dropped).toBe(0);
  });

  it('writes native tool turns as text', () => {
    expect(toolTurnsAsText([{ role: 'assistant', content: 'checking', toolCalls: [{ id: 'a', name: 'lookup', arguments: '{"q":"x"}' }] }, { role: 'tool', toolCallId: 'a', content: 'ok' }]))
      .toEqual([{ role: 'assistant', content: 'checking\n```json\n{"tool":"lookup","arguments":{"q":"x"}}\n```' }, { role: 'user', content: 'Result of lookup:\nok' }]);
  });
});
