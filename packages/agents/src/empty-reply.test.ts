/**
 * A run that called tools and then replied with NO text is asked once more for its answer (`emptyReplyRetries`), and
 * the supervisor's `think` tool no longer echoes the thought back.
 *
 * Seen live with Claude Haiku 4.5 under a supervisor: the model wrote its whole answer into `think`, the tool returned
 * the thought verbatim, and the model ended its turn with an empty reply, so the run returned `output: ''`.
 */
import { describe, it, expect } from 'vitest';
import type { ExecutionContext, ModelRequest, ModelResponse, Model } from '@weaveintel/core';
import { Capabilities, weaveToolRegistry, weaveTool } from '@weaveintel/core';
import { weaveAgent, DEFAULT_EMPTY_REPLY_PROMPT } from './agent.js';
import { makeCtx } from './test-helpers.js';

type Turn = { text: string } | { calls: Array<{ name: string; args: Record<string, unknown> }> };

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
      requests.push({ ...req, messages: [...req.messages] });
      const t = turns[i++] ?? { text: '(no more turns)' };
      const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
      if ('text' in t) return { id: `r${i}`, model: 'scripted', content: t.text, finishReason: 'stop', usage };
      return { id: `r${i}`, model: 'scripted', content: '', finishReason: 'tool_calls', usage, toolCalls: t.calls.map((c, k) => ({ id: `tc${i}_${k}`, name: c.name, arguments: JSON.stringify(c.args) })) };
    },
  };
}

const lookupTools = () => {
  const tools = weaveToolRegistry();
  tools.register(weaveTool({ name: 'lookup', description: 'Look a record up.', parameters: { type: 'object', properties: {} }, execute: async () => 'INC-42 is breaching' }));
  return tools;
};
const ask = { messages: [{ role: 'user' as const, content: 'what needs attention?' }] };
const READ_THEN_EMPTY: Turn[] = [{ calls: [{ name: 'lookup', args: {} }] }, { text: '' }, { text: 'INC-42 is breaching.' }];

describe('an empty reply after tools is asked for once', () => {
  it('asks for the answer in a new user message and returns it', async () => {
    const model = scripted(READ_THEN_EMPTY);
    const result = await weaveAgent({ model, tools: lookupTools(), maxSteps: 5 }).run(makeCtx(), ask);
    expect(result.output).toBe('INC-42 is breaching.');
    expect(model.requests).toHaveLength(3);
    const third = model.requests[2]!.messages;
    expect(third.at(-1)).toEqual({ role: 'user', content: DEFAULT_EMPTY_REPLY_PROMPT });
    // The empty turn is not kept: the request goes straight from the tool result to the ask.
    expect(third.at(-2)?.role).toBe('tool');
  });

  it('uses the caller’s own words when given', async () => {
    const model = scripted(READ_THEN_EMPTY);
    await weaveAgent({ model, tools: lookupTools(), maxSteps: 5, emptyReplyPrompt: 'Answer now, please.' }).run(makeCtx(), ask);
    expect(model.requests[2]!.messages.at(-1)).toEqual({ role: 'user', content: 'Answer now, please.' });
  });

  it('asks at most emptyReplyRetries times (default once), then returns the empty reply', async () => {
    const model = scripted([{ calls: [{ name: 'lookup', args: {} }] }, { text: '' }, { text: '' }, { text: 'never asked for' }]);
    const result = await weaveAgent({ model, tools: lookupTools(), maxSteps: 6 }).run(makeCtx(), ask);
    expect(result.output).toBe('');
    expect(result.status).toBe('completed');
    expect(model.requests).toHaveLength(3);
  });

  it('emptyReplyRetries: 0 keeps the empty reply', async () => {
    const model = scripted(READ_THEN_EMPTY);
    const result = await weaveAgent({ model, tools: lookupTools(), maxSteps: 5, emptyReplyRetries: 0 }).run(makeCtx(), ask);
    expect(result.output).toBe('');
    expect(model.requests).toHaveLength(2);
  });

  it('does not ask a run that used no tools', async () => {
    const model = scripted([{ text: '' }, { text: 'never asked for' }]);
    const result = await weaveAgent({ model, tools: lookupTools(), maxSteps: 5 }).run(makeCtx(), ask);
    expect(result.output).toBe('');
    expect(model.requests).toHaveLength(1);
  });

  it('does not ask on the last step, so the run never becomes a step-limit failure', async () => {
    const model = scripted(READ_THEN_EMPTY);
    const result = await weaveAgent({ model, tools: lookupTools(), maxSteps: 2 }).run(makeCtx(), ask);
    expect(result.status).toBe('completed');
    expect(model.requests).toHaveLength(2);
  });

  it('works the same on the streaming path', async () => {
    const model = scripted(READ_THEN_EMPTY);
    const agent = weaveAgent({ model, tools: lookupTools(), maxSteps: 5 });
    let output: string | undefined;
    for await (const ev of agent.runStream!(makeCtx(), ask)) if (ev.type === 'done') output = ev.result?.output;
    expect(output).toBe('INC-42 is breaching.');
  });
});

describe('the supervisor’s think tool', () => {
  const worker = { name: 'researcher', description: 'Finds facts.', model: scripted([{ text: 'fact' }]) };

  it('does not echo the thought back, and says the person has not seen it', async () => {
    const answer = 'There are 7 open incidents and INC-42 is breaching.';
    const model = scripted([{ calls: [{ name: 'think', args: { thought: answer, reasoning_phase: 'synthesis' } }] }, { text: 'Seven open; INC-42 breaching.' }]);
    const result = await weaveAgent({ model, workers: [worker], maxSteps: 5 }).run(makeCtx(), ask);
    const thinkResult = result.steps.find((s) => s.toolCall?.name === 'think')?.toolCall?.result ?? '';
    expect(thinkResult).not.toContain(answer);
    expect(thinkResult).toMatch(/person has not seen it/);
    expect(thinkResult).toMatch(/SYNTHESIS/);
  });

  it('tells the model its notes are private and the answer belongs in its reply', async () => {
    const model = scripted([{ text: 'hi' }]);
    await weaveAgent({ model, workers: [worker], maxSteps: 3 }).run(makeCtx(), ask);
    const think = model.requests[0]!.tools?.find((t) => t.name === 'think');
    expect(think?.description).toMatch(/never write your answer here/);
  });

  it('a supervisor that answered inside think and then said nothing is asked and answers', async () => {
    const model = scripted([{ calls: [{ name: 'think', args: { thought: 'The answer is 7.' } }] }, { text: '' }, { text: 'Seven.' }]);
    const result = await weaveAgent({ model, workers: [worker], maxSteps: 5 }).run(makeCtx(), ask);
    expect(result.output).toBe('Seven.');
  });
});
