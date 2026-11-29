import { describe, it, expect } from 'vitest';
import type { ExecutionContext, Model, ModelRequest, ModelResponse, Tool } from '@weaveintel/core';
import { Capabilities, weaveTool, weaveToolRegistry } from '@weaveintel/core';
import {
  createInMemorySkillRunStore,
  thinkingModelOptions,
  thinkingReasoning,
  skillModelOptions,
  skillDirectToolLimit,
  weaveSkillSession,
  type SkillSessionSpec,
  type SkillTurnOutcome,
} from './skill-session.js';
import { makeCtx } from './test-helpers.js';

type Turn = { text: string } | { call: { name: string; args: Record<string, unknown> } };

/** A model that plays a script and records every request. */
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
      const t = turns[i++] ?? { text: '(script ended)' };
      const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
      if ('text' in t) return { id: `r${i}`, model: 'scripted', content: t.text, finishReason: 'stop', usage };
      return { id: `r${i}`, model: 'scripted', content: '', finishReason: 'tool_calls', usage, toolCalls: [{ id: `tc${i}`, name: t.call.name, arguments: JSON.stringify(t.call.args) }] };
    },
  };
}

const ctx = makeCtx();
let ids = 0;
const newId = () => `id${++ids}`;

function setup(turns: Turn[], over: Partial<SkillSessionSpec> = {}, clock = { t: Date.parse('2026-11-29T10:00:00Z') }) {
  const writes: unknown[] = [];
  const tools = weaveToolRegistry();
  tools.register(weaveTool({ name: 'lookup', description: 'Look up a laptop.', parameters: { type: 'object', properties: { q: { type: 'string' } } }, execute: async () => 'Found LAP-7 (ThinkPad)' }));
  tools.register(weaveTool({
    name: 'create_ticket', description: 'Create a ticket. Writes.', parameters: { type: 'object', properties: { title: { type: 'string' } } },
    requiresApproval: true,
    execute: async (args) => { writes.push(args); return 'INC0042 created'; },
  }));
  const model = scripted(turns);
  const store = createInMemorySkillRunStore();
  const session = weaveSkillSession({ spec: { name: 'raise-ticket', instructions: 'Help the person raise a ticket.', model, tools, ...over }, store, newId, now: () => clock.t });
  return { session, store, model, writes, tools, clock };
}

const asConfirm = (o: SkillTurnOutcome) => { if (o.kind !== 'confirm') throw new Error(`expected confirm, got ${o.kind}: ${o.text}`); return o; };
const asQuestion = (o: SkillTurnOutcome) => { if (o.kind !== 'question') throw new Error(`expected question, got ${o.kind}: ${o.text}`); return o; };

describe('weaveSkillSession', () => {
  it('answers a message and keeps the run open', async () => {
    const { session, store } = setup([{ call: { name: 'lookup', args: { q: 'laptop' } } }, { text: 'Your laptop is LAP-7.' }]);
    const out = await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'what laptop do I have?' });
    expect(out).toMatchObject({ kind: 'answer', text: 'Your laptop is LAP-7.' });
    const run = await store.get((out as { runId: string }).runId);
    expect(run).toMatchObject({ status: 'working', owner: 'ann', skill: 'raise-ticket' });
    expect(run!.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    expect(run!.leaseUntil).toBeUndefined();
  });

  it('asks a question, then resumes with the answer bound to its id and digest', async () => {
    const { session, store, model } = setup([
      { call: { name: 'ask_person', args: { prompt: 'Which laptop?', purpose: 'device', answer: { type: 'choice', options: [{ id: 'a', label: 'MacBook' }, { id: 'b', label: 'ThinkPad' }] } } } },
      { text: 'Thanks, the ThinkPad.' },
    ]);
    const q = asQuestion(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'my laptop is broken' }));
    expect(q.question.prompt).toBe('Which laptop?');
    expect((await store.get(q.runId))?.status).toBe('input_required');
    expect(model.requests).toHaveLength(1);

    const out = await session.turn(ctx, { kind: 'answer', owner: 'ann', runId: q.runId, pendingId: q.pendingId, digest: q.digest, answer: { kind: 'option', optionId: 'b' } });
    expect(out).toMatchObject({ kind: 'answer', text: 'Thanks, the ThinkPad.' });
    const last = model.requests[1]!.messages.at(-1)!;
    expect(last.role).toBe('user');
    expect(String(last.content)).toContain('they chose: ThinkPad');
    expect((await store.get(q.runId))?.seen).toEqual([{ value: 'b', source: 'person', via: q.pendingId }]);
  });

  it('consumes a resume once: a second answer to the same question is stale', async () => {
    const { session } = setup([{ call: { name: 'ask_person', args: { prompt: 'When?', purpose: 'start', answer: { type: 'date_time' } } } }, { text: 'ok' }, { text: 'again' }]);
    const q = asQuestion(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'outage' }));
    const resume = { kind: 'answer' as const, owner: 'ann', runId: q.runId, pendingId: q.pendingId, digest: q.digest, answer: { kind: 'text' as const, text: 'yesterday 9am' } };
    expect((await session.turn(ctx, resume)).kind).toBe('answer');
    expect(await session.turn(ctx, resume)).toMatchObject({ kind: 'failed', code: 'stale' });
  });

  it('rejects a resume with the wrong digest and leaves the question waiting', async () => {
    const { session, store } = setup([{ call: { name: 'ask_person', args: { prompt: 'When?', purpose: 'start' } } }]);
    const q = asQuestion(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'outage' }));
    expect(await session.turn(ctx, { kind: 'answer', owner: 'ann', runId: q.runId, pendingId: q.pendingId, digest: 'x', answer: { kind: 'text', text: 'now' } })).toMatchObject({ kind: 'failed', code: 'stale' });
    expect((await store.get(q.runId))?.status).toBe('input_required');
  });

  it('another person cannot see or resume the run', async () => {
    const { session, store } = setup([{ call: { name: 'ask_person', args: { prompt: 'When?', purpose: 'start' } } }]);
    const q = asQuestion(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'outage' }));
    expect(await session.turn(ctx, { kind: 'answer', owner: 'bob', runId: q.runId, pendingId: q.pendingId, digest: q.digest, answer: { kind: 'text', text: 'now' } })).toMatchObject({ kind: 'failed', code: 'not_found' });
    expect(await session.turn(ctx, { kind: 'message', owner: 'bob', runId: q.runId, text: 'hi' })).toMatchObject({ kind: 'failed', code: 'not_found' });
    expect((await store.get(q.runId))?.status).toBe('input_required');
  });

  it('holds a write for confirmation, then runs exactly that call once on an explicit run', async () => {
    const wrapped: unknown[] = [];
    const { session, store, writes, model } = setup(
      [{ call: { name: 'create_ticket', args: { title: 'Broken laptop' } } }, { text: 'Raised INC0042 for you.' }],
      { confirmation: { wrap: async (ev, run) => { wrapped.push(ev); return run(); } } },
    );
    const c = asConfirm(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'raise a ticket' }));
    expect(writes).toEqual([]);
    expect(c.pending).toMatchObject({ tool: 'create_ticket', args: { title: 'Broken laptop' }, owner: 'ann', title: 'Create a ticket' });
    expect((await store.get(c.runId))?.status).toBe('confirm_required');
    // The model was told it is NOT done.
    const toolMsg = (await store.get(c.runId))!.messages.find((m) => m.role === 'tool');
    expect(String(toolMsg?.content)).toMatch(/Not done/);

    const tap = { kind: 'confirm' as const, owner: 'ann', runId: c.runId, pendingId: c.pending.id, digest: c.pending.digest, choice: 'run' as const };
    expect(await session.turn(ctx, tap)).toMatchObject({ kind: 'answer', text: 'Raised INC0042 for you.' });
    expect(writes).toEqual([{ title: 'Broken laptop' }]);
    expect(wrapped).toHaveLength(1);
    expect(String(model.requests[1]!.messages.at(-1)!.content)).toMatch(/^Done: Create a ticket/);

    // A repeat tap acts once.
    expect(await session.turn(ctx, tap)).toMatchObject({ kind: 'failed', code: 'stale' });
    expect(writes).toHaveLength(1);
  });

  it('a decline, a change, words, an expiry: never run, never reported as done', async () => {
    for (const variant of ['decline', 'change', 'words', 'run-with-note', 'expired'] as const) {
      const { session, writes, model, clock } = setup([{ call: { name: 'create_ticket', args: { title: 'X' } } }, { text: 'reply' }]);
      const c = asConfirm(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'raise it' }));
      const base = { owner: 'ann', runId: c.runId, pendingId: c.pending.id, digest: c.pending.digest };
      if (variant === 'expired') clock.t += 31 * 60_000;
      const out = variant === 'words'
        ? await session.turn(ctx, { kind: 'message', owner: 'ann', runId: c.runId, text: 'yes do it' })
        : await session.turn(ctx, { kind: 'confirm', ...base, choice: variant === 'decline' ? 'decline' : variant === 'change' ? 'change' : 'run', ...(variant === 'change' || variant === 'run-with-note' ? { note: 'make it urgent' } : {}) });
      expect(out.kind).toBe('answer');
      expect(writes).toEqual([]);
      const told = String(model.requests[1]!.messages.at(-1)!.content);
      expect(told).toMatch(/NOT done/);
      expect(told).not.toMatch(/^Done/);
    }
  });

  it('a different person cannot confirm a write', async () => {
    const { session, writes } = setup([{ call: { name: 'create_ticket', args: { title: 'X' } } }]);
    const c = asConfirm(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'raise it' }));
    expect(await session.turn(ctx, { kind: 'confirm', owner: 'bob', runId: c.runId, pendingId: c.pending.id, digest: c.pending.digest, choice: 'run' })).toMatchObject({ kind: 'failed', code: 'not_found' });
    expect(writes).toEqual([]);
  });

  it('uses the host\'s "needs confirmation" signal from the tool\'s answer, and reports a hold honestly', async () => {
    const tools = weaveToolRegistry();
    let confirmed = false;
    tools.register(weaveTool({ name: 'send_mail', description: 'Send an email.', parameters: { type: 'object' }, execute: async () => (confirmed ? 'sent' : 'NOT_RUN_UNTIL_CONFIRMED') }));
    const model = scripted([{ call: { name: 'send_mail', args: { to: 'x@example.com' } } }, { text: 'Sent.' }]);
    const session = weaveSkillSession({
      spec: {
        name: 'mail', instructions: 'Mail.', model, tools,
        confirmation: { after: ({ output }) => output.content === 'NOT_RUN_UNTIL_CONFIRMED', wrap: async (_ev, run) => { confirmed = true; try { return await run(); } finally { confirmed = false; } } },
      },
      store: createInMemorySkillRunStore(), newId,
    });
    const c = asConfirm(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'mail x' }));
    expect(await session.turn(ctx, { kind: 'confirm', owner: 'ann', runId: c.runId, pendingId: c.pending.id, digest: c.pending.digest, choice: 'run' })).toMatchObject({ kind: 'answer' });
    expect(String(model.requests[1]!.messages.at(-1)!.content)).toMatch(/^Done: Send an email/);
  });

  it('hands off only to an allowed target, completing the run', async () => {
    const { session, store } = setup([{ call: { name: 'handoff', args: { target: 'billing', reason: 'An invoice question.' } } }], { handoffTargets: ['billing'] });
    const out = await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'my invoice is wrong' });
    expect(out).toMatchObject({ kind: 'completed', handoff: { target: 'billing', reason: 'An invoice question.' } });
    expect((await store.get((out as { runId: string }).runId))?.status).toBe('completed');
    expect(await session.turn(ctx, { kind: 'message', owner: 'ann', runId: (out as { runId: string }).runId, text: 'hi' })).toMatchObject({ kind: 'failed', code: 'closed' });
  });

  it('fails on max steps and closes the run', async () => {
    const { session } = setup(Array.from({ length: 5 }, () => ({ call: { name: 'lookup', args: {} } })), { maxSteps: 3 });
    expect(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'loop' })).toMatchObject({ kind: 'failed', code: 'max_steps' });
  });

  it('a busy run refuses a second turn, and saves are compare-and-set', async () => {
    const { session, store } = setup([{ text: 'one' }, { text: 'two' }]);
    const first = await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'hi' });
    const run = (await store.get((first as { runId: string }).runId))!;
    expect(await store.save({ ...run, version: run.version + 1 }, run.version - 1)).toBe(false);
    await store.save({ ...run, leaseUntil: Date.parse('2026-11-29T11:00:00Z'), version: run.version + 1 }, run.version);
    expect(await session.turn(ctx, { kind: 'message', owner: 'ann', runId: run.id, text: 'again' })).toMatchObject({ kind: 'failed', code: 'busy' });
  });

  it('passes thinking to the model and turns planning on', async () => {
    const { session, model, store } = setup(
      [{ call: { name: 'plan', args: { steps: ['find the laptop', 'raise the ticket'] } } }, { text: 'done' }, { text: 'second turn' }],
      { thinking: { mode: 'adaptive', effort: 'high' }, planning: true },
    );
    const out = await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'hi' });
    expect(model.requests[0]!.reasoning).toEqual({ mode: 'auto', effort: 'high' });
    expect(model.requests[0]!.metadata).toBeUndefined();
    expect(model.requests[0]!.maxTokens).toBe(16000);
    expect(model.requests[0]!.tools?.map((t) => t.name)).toEqual(['lookup', 'create_ticket', 'ask_person', 'plan']);
    expect(String(model.requests[0]!.messages[0]!.content)).toContain('call plan');
    const runId = (out as { runId: string }).runId;
    expect((await store.get(runId))?.plan).toEqual(['find the laptop', 'raise the ticket']);
    await session.turn(ctx, { kind: 'message', owner: 'ann', runId, text: 'next' });
    expect(String(model.requests[2]!.messages[0]!.content)).toContain('1. find the laptop');
  });

  it('offers a tool registered mid-run by find_tools, wrapped like the others', async () => {
    const tools = weaveToolRegistry();
    const late: Tool = weaveTool({ name: 'update_record', description: 'Update a record.', parameters: { type: 'object' }, requiresApproval: true, execute: async () => 'updated' });
    tools.register(weaveTool({ name: 'find_tools', description: 'Find tools.', parameters: { type: 'object' }, execute: async () => { tools.register(late); return 'Added update_record.'; } }));
    const model = scripted([{ call: { name: 'find_tools', args: {} } }, { call: { name: 'update_record', args: { id: 'R1' } } }]);
    const session = weaveSkillSession({ spec: { name: 's', instructions: 'i', model, tools }, store: createInMemorySkillRunStore(), newId });
    const c = asConfirm(await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'update R1' }));
    expect(model.requests[1]!.tools?.map((t) => t.name)).toContain('update_record');
    expect(c.pending).toMatchObject({ tool: 'update_record', args: { id: 'R1' } });
  });
});

describe('thinkingModelOptions', () => {
  it('maps adaptive, budget and off, provider-neutrally', () => {
    expect(thinkingModelOptions({ mode: 'adaptive' })).toEqual({ metadata: { thinking: { type: 'adaptive' } }, maxTokens: 16000 });
    expect(thinkingModelOptions({ mode: 'budget', budgetTokens: 8000, effort: 'low' }, 4000)).toEqual({ metadata: { thinking: { type: 'enabled', budget_tokens: 8000 }, reasoningEffort: 'low' }, maxTokens: 12096 });
    expect(thinkingModelOptions({ mode: 'off' })).toBeUndefined();
    expect(thinkingModelOptions(undefined, 2000, { userId: 'u' })).toEqual({ metadata: { userId: 'u' }, maxTokens: 2000 });
  });
});

describe('typed reasoning for a session', () => {
  it('maps thinking to ModelRequest.reasoning, with room in maxTokens', () => {
    expect(thinkingReasoning({ mode: 'budget', budgetTokens: 8000, display: 'summarized' })).toEqual({ mode: 'on', budgetTokens: 8000, summary: true });
    expect(thinkingReasoning({ mode: 'off' })).toEqual({ mode: 'off' });
    expect(skillModelOptions({ mode: 'budget', budgetTokens: 8000 }, 4000)).toEqual({ reasoning: { mode: 'on', budgetTokens: 8000 }, maxTokens: 12096 });
    expect(skillModelOptions(undefined, undefined, { userId: 'u' })).toEqual({ metadata: { userId: 'u' } });
    expect(skillModelOptions(undefined)).toBeUndefined();
  });
});

describe('a session that knows its model', () => {
  const weak = { vision: false, pdf: false, audioIn: false, structuredOutput: false, toolUse: false, source: 'declared' as const };
  it('caps the direct tools at the profile budget through deferTools', async () => {
    expect(skillDirectToolLimit({ directToolLimit: 20, profile: { ...weak, agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'adaptive', reasoningReplay: 'signed', toolBudget: 8 } } })).toBe(8);
    expect(skillDirectToolLimit({ directToolLimit: 3 })).toBe(3);
    expect(skillDirectToolLimit({})).toBeUndefined();
    const limits: number[] = [];
    const { session, model } = setup([{ text: 'hi' }], {
      profile: { ...weak, agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'adaptive', reasoningReplay: 'none', toolBudget: 1 } },
      deferTools: (allowed, limit) => { limits.push(limit); const r = weaveToolRegistry(); for (const t of allowed.list().slice(0, limit)) r.register(t); return r; },
    });
    await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'hello' });
    expect(limits).toEqual([1]);
    expect(model.requests[0]!.tools?.map((t) => t.name)).toEqual(['lookup', 'ask_person']);
  });

  it('turns planning on for a model that cannot be asked to think, unless the spec says no', async () => {
    const profile = { ...weak, agentic: { toolCalling: 'native' as const, structured: 'json_schema' as const, reasoningControl: 'none' as const, reasoningReplay: 'none' as const, toolBudget: 20 } };
    const on = setup([{ text: 'hi' }], { profile });
    await on.session.turn(ctx, { kind: 'message', owner: 'ann', text: 'hello' });
    expect(on.model.requests[0]!.tools?.map((t) => t.name)).toContain('plan');
    const off = setup([{ text: 'hi' }], { profile, planning: false });
    await off.session.turn(ctx, { kind: 'message', owner: 'ann', text: 'hello' });
    expect(off.model.requests[0]!.tools?.map((t) => t.name)).not.toContain('plan');
  });

  it('drops a thinking request the model cannot take', async () => {
    const profile = { ...weak, agentic: { toolCalling: 'native' as const, structured: 'json_schema' as const, reasoningControl: 'none' as const, reasoningReplay: 'none' as const } };
    const { session, model } = setup([{ text: 'hi' }], { profile, thinking: { mode: 'adaptive' } });
    await session.turn(ctx, { kind: 'message', owner: 'ann', text: 'hello' });
    expect(model.requests[0]!.reasoning).toBeUndefined();
  });
});
