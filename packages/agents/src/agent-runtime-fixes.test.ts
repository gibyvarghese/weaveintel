/**
 * Regression tests: the per-tool approval flag `requiresApproval`, tools added to the registry mid-run,
 * model request options (thinking) on every call, `EndTurnSignal`, and `AgentResult.messages`.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ExecutionContext, ModelRequest, ModelResponse, Model, Tool } from '@weaveintel/core';
import { Capabilities, weaveToolRegistry, weaveTool } from '@weaveintel/core';
import { weaveAgent } from './agent.js';
import { EndTurnSignal, endTurnOf } from './end-turn.js';
import type { InterruptHandler } from './interrupt.js';
import { makeCtx } from './test-helpers.js';

type Turn = { text: string } | { calls: Array<{ name: string; args: Record<string, unknown>; id?: string }> };

function scripted(turns: Turn[]): Model & { requests: ModelRequest[] } {
  const caps = new Set([Capabilities.Chat, Capabilities.ToolCalling]);
  const requests: ModelRequest[] = [];
  let i = 0;
  return {
    requests,
    info: { provider: 'stub', modelId: 'scripted', capabilities: caps },
    capabilities: caps,
    hasCapability: (id) => caps.has(id),
    async generate(_ctx: ExecutionContext, req: ModelRequest): Promise<ModelResponse> {
      requests.push(req);
      const t = turns[i++] ?? { text: '(done)' };
      const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
      if ('text' in t) return { id: `r${i}`, model: 'scripted', content: t.text, finishReason: 'stop', usage };
      return {
        id: `r${i}`, model: 'scripted', content: '', finishReason: 'tool_calls', usage,
        toolCalls: t.calls.map((c, k) => ({ id: c.id ?? `tc${i}_${k}`, name: c.name, arguments: JSON.stringify(c.args) })),
      };
    },
  };
}

const echo = (name: string, opts: { requiresApproval?: boolean } = {}): Tool =>
  weaveTool({
    name,
    description: `The ${name} tool.`,
    parameters: { type: 'object', properties: {} },
    ...(opts.requiresApproval !== undefined ? { requiresApproval: opts.requiresApproval } : {}),
    execute: async () => `${name} ran`,
  });

describe('per-tool approval (requiresApproval)', () => {
  it('fires onInterrupt for a tool defined with requiresApproval: true', async () => {
    const tools = weaveToolRegistry();
    tools.register(echo('delete_thing', { requiresApproval: true }));
    const handler = vi.fn<InterruptHandler>(async () => ({ action: 'reject' as const, feedback: 'no' }));
    const agent = weaveAgent({ model: scripted([{ calls: [{ name: 'delete_thing', args: {} }] }, { text: 'ok' }]), tools, onInterrupt: handler });
    const result = await agent.run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(result.steps[0]?.toolCall?.result).toMatch(/rejected by human reviewer/);
  });

  it('still honours the legacy schema name requireApproval', async () => {
    const tool = echo('legacy');
    const legacy: Tool = { ...tool, schema: { ...tool.schema, requireApproval: true } as Tool['schema'] };
    const tools = weaveToolRegistry();
    tools.register(legacy);
    const handler = vi.fn<InterruptHandler>(async () => ({ action: 'approve' as const }));
    await weaveAgent({ model: scripted([{ calls: [{ name: 'legacy', args: {} }] }, { text: 'ok' }]), tools, onInterrupt: handler })
      .run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('does not interrupt a tool without the flag', async () => {
    const tools = weaveToolRegistry();
    tools.register(echo('read_thing'));
    const handler = vi.fn<InterruptHandler>(async () => ({ action: 'approve' as const }));
    await weaveAgent({ model: scripted([{ calls: [{ name: 'read_thing', args: {} }] }, { text: 'ok' }]), tools, onInterrupt: handler })
      .run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(handler).not.toHaveBeenCalled();
  });
});

describe('tools added to the registry mid-run', () => {
  function finder(tools: ReturnType<typeof weaveToolRegistry>): Tool {
    return weaveTool({
      name: 'find_tools',
      description: 'Find more tools.',
      parameters: { type: 'object', properties: {} },
      execute: async () => { tools.register(echo('late_tool')); return 'Added late_tool.'; },
    });
  }

  it('offers a tool added by find_tools to the model on the next step, and runs it', async () => {
    const tools = weaveToolRegistry();
    tools.register(finder(tools));
    const model = scripted([{ calls: [{ name: 'find_tools', args: {} }] }, { calls: [{ name: 'late_tool', args: {} }] }, { text: 'done' }]);
    const result = await weaveAgent({ model, tools }).run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(model.requests[0]?.tools?.map((t) => t.name)).toEqual(['find_tools']);
    expect(model.requests[1]?.tools?.map((t) => t.name)).toEqual(['find_tools', 'late_tool']);
    expect(result.steps[1]?.toolCall?.result).toBe('late_tool ran');
  });

  it('sees tools added mid-run when handoffs are configured too', async () => {
    const tools = weaveToolRegistry();
    tools.register(finder(tools));
    const peer = weaveAgent({ name: 'peer', model: scripted([{ text: 'peer' }]) });
    const model = scripted([{ calls: [{ name: 'find_tools', args: {} }] }, { calls: [{ name: 'late_tool', args: {} }] }, { text: 'done' }]);
    const result = await weaveAgent({ model, tools, handoffs: [{ name: 'peer', description: 'A peer.', agent: peer }] })
      .run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(model.requests[1]?.tools?.map((t) => t.name)).toContain('late_tool');
    expect(model.requests[1]?.tools?.map((t) => t.name)).toContain('transfer_to_peer');
    expect(result.steps[1]?.toolCall?.result).toBe('late_tool ran');
  });

  it('builds definitions once when the registry does not change', async () => {
    const tools = weaveToolRegistry();
    tools.register(echo('a'));
    const spy = vi.spyOn(tools, 'toDefinitions');
    await weaveAgent({ model: scripted([{ calls: [{ name: 'a', args: {} }] }, { calls: [{ name: 'a', args: {} }] }, { text: 'x' }]), tools })
      .run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('modelOptions (thinking and other provider options)', () => {
  it('sends the same request options on every model call', async () => {
    const tools = weaveToolRegistry();
    tools.register(echo('a'));
    const model = scripted([{ calls: [{ name: 'a', args: {} }] }, { text: 'x' }]);
    await weaveAgent({ model, tools, modelOptions: { maxTokens: 16000, metadata: { thinking: { type: 'adaptive' } } } })
      .run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(model.requests).toHaveLength(2);
    for (const r of model.requests) {
      expect(r.maxTokens).toBe(16000);
      expect(r.metadata).toEqual({ thinking: { type: 'adaptive' } });
    }
  });

  it('passes them on the streaming path too', async () => {
    const model = scripted([{ text: 'x' }]);
    const agent = weaveAgent({ model, modelOptions: { metadata: { reasoningEffort: 'high' } } });
    for await (const _ev of agent.runStream!(makeCtx(), { messages: [{ role: 'user', content: 'go' }] })) { /* drain */ }
    expect(model.requests[0]?.metadata).toEqual({ reasoningEffort: 'high' });
  });
});

describe('EndTurnSignal', () => {
  const asker = weaveTool({
    name: 'ask',
    description: 'Ask the person.',
    parameters: { type: 'object', properties: {} },
    execute: async () => { throw new EndTurnSignal('Asked. Wait for the answer.', { q: 'which one?' }); },
  });

  it('ends the turn, keeps every tool call answered, and returns the conversation', async () => {
    const tools = weaveToolRegistry();
    tools.register(asker);
    tools.register(echo('b'));
    const model = scripted([{ calls: [{ name: 'b', args: {}, id: 'c1' }, { name: 'ask', args: {}, id: 'c2' }] }, { text: 'never reached' }]);
    const result = await weaveAgent({ model, tools, systemPrompt: 'sys' }).run(makeCtx(), { messages: [{ role: 'user', content: 'go' }] });
    expect(result.status).toBe('needs_approval');
    expect(model.requests).toHaveLength(1);
    expect(endTurnOf(result)).toEqual({ toolName: 'ask', toolCallId: 'c2', payload: { q: 'which one?' } });
    const toolMsgs = result.messages.filter((m) => m.role === 'tool');
    expect(toolMsgs.map((m) => m.toolCallId)).toEqual(['c1', 'c2']);
    expect(String(toolMsgs[1]?.content)).toContain('Asked. Wait for the answer.');
    expect(result.messages[0]?.role).toBe('system');
  });

  it('ends the turn on the streaming path', async () => {
    const tools = weaveToolRegistry();
    tools.register(asker);
    const agent = weaveAgent({ model: scripted([{ calls: [{ name: 'ask', args: {} }] }, { text: 'never' }]), tools });
    let done: unknown;
    for await (const ev of agent.runStream!(makeCtx(), { messages: [{ role: 'user', content: 'go' }] })) if (ev.type === 'done') done = ev.result;
    expect((done as { status: string }).status).toBe('needs_approval');
    expect(endTurnOf(done as { metadata?: Record<string, unknown> })?.payload).toEqual({ q: 'which one?' });
  });

  it('returns the conversation on a completed run', async () => {
    const result = await weaveAgent({ model: scripted([{ text: 'hello' }]) }).run(makeCtx(), { messages: [{ role: 'user', content: 'hi' }] });
    expect(result.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(result.output).toBe('hello');
  });
});
