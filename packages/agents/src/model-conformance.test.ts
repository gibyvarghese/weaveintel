/**
 * The conformance matrix: one skill, seven kinds of model, the same end state.
 *
 * Each fake model below emulates one way real models differ — and REJECTS a request the way the real API would
 * when it is sent something it cannot take. The same multi-step skill-session scenario runs on each:
 *
 *   1. the person says their laptop is broken  → the skill asks which laptop (a question)
 *   2. the person picks "ThinkPad"             → the skill looks it up (a tool result), then wants to raise a
 *                                                 ticket: the write is held for confirmation
 *   3. the person taps run                     → the ticket is raised once, and the skill says so (a JSON answer)
 *
 * The decisions come from one shared "brain" that reads the conversation, so every model makes the same choices;
 * only the wire differs. Fakes only — no network, no keys.
 */
import { describe, expect, it } from 'vitest';
import type { ExecutionContext, Message, Model, ModelCapabilityProfile, ModelRequest, ModelResponse, ReasoningPart, ToolCall } from '@weaveintel/core';
import { Capabilities, weaveTool, weaveToolRegistry } from '@weaveintel/core';
import { createInMemorySkillRunStore, weaveSkillSession, type SkillTurnOutcome } from './skill-session.js';
import { estimateRequestTokens, type ModelAdaptEvent } from './model-adapter.js';
import { makeCtx } from './test-helpers.js';

type Decision = { readonly call: { readonly name: string; readonly args: Record<string, unknown> } } | { readonly text: string };

const textOf = (m: Message): string => (typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join(''));

/** What the skill does next, read from the conversation in either form (native tool turns or text). */
function brain(req: ModelRequest): Decision {
  const users = req.messages.filter((m) => m.role === 'user').map(textOf);
  const assistants = req.messages.filter((m) => m.role === 'assistant');
  const results = req.messages.filter((m) => m.role === 'tool' || m.role === 'user').map(textOf);
  const asked = (name: string): boolean => assistants.some((m) => m.toolCalls?.some((c) => c.name === name) || textOf(m).includes(`"tool":"${name}"`));
  if (users.some((u) => u.startsWith('Done:'))) return { text: JSON.stringify({ reply: 'Raised INC0042 for your ThinkPad.', ticket: 'INC0042' }) };
  if (asked('create_ticket')) return { text: JSON.stringify({ reply: 'Waiting for your confirmation.', ticket: '' }) };
  if (results.some((r) => r.includes('LAP-7'))) return { call: { name: 'create_ticket', args: { title: 'Broken ThinkPad', device: 'LAP-7' } } };
  if (users.some((u) => u.includes('they chose'))) return { call: { name: 'lookup_laptop', args: { model: 'ThinkPad' } } };
  return { call: { name: 'ask_person', args: { prompt: 'Which laptop?', purpose: 'device', answer: { type: 'choice', options: [{ id: 'a', label: 'MacBook' }, { id: 'b', label: 'ThinkPad' }] } } } };
}

const usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
const caps = new Set([Capabilities.Chat, Capabilities.ToolCalling]);

interface Fake extends Model { readonly requests: ModelRequest[] }

function fake(modelId: string, provider: string, respond: (req: ModelRequest, n: number) => ModelResponse): Fake {
  const requests: ModelRequest[] = [];
  return {
    requests,
    info: { provider, modelId, capabilities: caps },
    capabilities: caps,
    hasCapability: (id) => caps.has(id),
    async generate(_ctx: ExecutionContext, req: ModelRequest): Promise<ModelResponse> {
      requests.push(req);
      return respond(req, requests.length);
    },
  };
}

const nativeCall = (id: string, d: Extract<Decision, { call: unknown }>): ToolCall => ({ id, name: d.call.name, arguments: JSON.stringify(d.call.args) });

/** A model with native tools and JSON schema output, plus a hook to change what it returns. */
function nativeModel(modelId: string, provider: string, opts: {
  check?: (req: ModelRequest) => void;
  extra?: (d: Decision, n: number) => Partial<ModelResponse>;
  wrapText?: (s: string) => string;
} = {}): Fake {
  return fake(modelId, provider, (req, n) => {
    opts.check?.(req);
    const d = brain(req);
    const extra = opts.extra?.(d, n) ?? {};
    if ('call' in d) return { id: `r${n}`, model: modelId, content: '', finishReason: 'tool_calls', usage, toolCalls: [nativeCall(`${modelId}-c${n}`, d)], ...extra };
    return { id: `r${n}`, model: modelId, content: opts.wrapText ? opts.wrapText(d.text) : d.text, finishReason: 'stop', usage, ...extra };
  });
}

const profile = (agentic: ModelCapabilityProfile['agentic'], more: Partial<ModelCapabilityProfile> = {}): ModelCapabilityProfile => ({
  vision: false, pdf: false, audioIn: false, structuredOutput: agentic?.structured === 'json_schema', toolUse: agentic?.toolCalling === 'native', source: 'declared', agentic, ...more,
});

const STRONG = { toolCalling: 'native', parallelToolCalls: true, structured: 'json_schema', reasoningControl: 'adaptive', reasoningReplay: 'none', toolBudget: 30 } as const;

// ─── The seven emulations ─────────────────────────────────────

/** (a) No native tools: a request with tool definitions, a tool turn or a tool result is rejected. */
function noNativeTools(): { model: Fake; profile: ModelCapabilityProfile } {
  let firstCall = true;
  const model = fake('plain-1', 'open', (req, n) => {
    if (req.tools?.length) throw new Error('400: this model does not support tools');
    if (req.messages.some((m) => m.role === 'tool' || m.toolCalls)) throw new Error('400: unknown role "tool"');
    if (req.responseFormat?.type === 'json_schema') throw new Error('400: response_format json_schema is not supported');
    const d = brain(req);
    if ('call' in d) {
      // Its first tool call is broken (a missing brace): the adapter must repair it, not guess.
      if (firstCall) { firstCall = false; return { id: `r${n}`, model: 'plain-1', content: '```json\n{"tool": "ask_person", "arguments": {"prompt": "Which laptop?"\n```', finishReason: 'stop', usage }; }
      return { id: `r${n}`, model: 'plain-1', content: `I will use a tool.\n\`\`\`json\n${JSON.stringify({ tool: d.call.name, arguments: d.call.args })}\n\`\`\``, finishReason: 'stop', usage };
    }
    return { id: `r${n}`, model: 'plain-1', content: `\`\`\`json\n${d.text}\n\`\`\``, finishReason: 'stop', usage };
  });
  return { model, profile: profile({ toolCalling: 'prompted', structured: 'prompted', reasoningControl: 'none', reasoningReplay: 'none', toolBudget: 8 }) };
}

/** (b) No JSON schema: JSON mode only, and its JSON comes wrapped in a sentence. */
function noJsonSchema(): { model: Fake; profile: ModelCapabilityProfile } {
  const model = nativeModel('jsonmode-1', 'open', {
    check: (req) => { if (req.responseFormat?.type === 'json_schema') throw new Error('400: json_schema is not supported, use json_object'); },
    wrapText: (s) => `Here is the answer: ${s}`,
  });
  return { model, profile: profile({ ...STRONG, structured: 'json_object' }) };
}

/** (c) Signed reasoning: an earlier assistant tool turn without its signed thinking is rejected (as Anthropic does). */
function signedReasoning(): { model: Fake; profile: ModelCapabilityProfile } {
  const issued = new Map<string, string>();
  const model = nativeModel('signed-1', 'signer', {
    check: (req) => {
      for (const m of req.messages) {
        for (const p of m.reasoning ?? []) if (p.provider !== 'signer') throw new Error('400: foreign reasoning block');
        if (m.role !== 'assistant' || !m.toolCalls?.length) continue;
        for (const c of m.toolCalls) {
          const sig = issued.get(c.id);
          if (sig && !(m.reasoning ?? []).some((p) => p.kind === 'signed' && p.signature === sig)) {
            throw new Error('400: messages: the assistant tool_use turn must start with its thinking block (signature missing)');
          }
        }
      }
    },
    extra: (d, n) => {
      const part: ReasoningPart = { provider: 'signer', model: 'signed-1', kind: 'signed', text: 'thinking...', signature: `sig-${n}` };
      if ('call' in d) issued.set(`signed-1-c${n}`, `sig-${n}`);
      return { reasoningParts: [part] };
    },
  });
  return { model, profile: profile({ ...STRONG, reasoningReplay: 'signed' }) };
}

/** (d) Reasoning that must be dropped: sending any reasoning back is rejected. */
function droppedReasoning(): { model: Fake; profile: ModelCapabilityProfile } {
  const model = nativeModel('drop-1', 'dropper', {
    check: (req) => { if (req.messages.some((m) => m.reasoning?.length)) throw new Error('400: reasoning items cannot be sent back to this model'); },
    extra: () => ({ reasoningParts: [{ provider: 'dropper', kind: 'encrypted', data: 'opaque' }] }),
  });
  return { model, profile: profile({ ...STRONG, reasoningReplay: 'drop', reasoningControl: 'effort' }) };
}

/** (e) Inline <think> tags: the thinking arrives inside the text. */
function inlineThink(): { model: Fake; profile: ModelCapabilityProfile } {
  const model = nativeModel('think-1', 'open', { wrapText: (s) => `<think>The person wants a ticket. I should confirm.</think>\n${s}` });
  return { model, profile: profile({ ...STRONG, inlineThinkTags: true, reasoningControl: 'always' }) };
}

/** (f) One tool per step: it tries to raise the ticket in the same step as the lookup; several calls in a turn are rejected. */
function oneToolPerStep(): { model: Fake; profile: ModelCapabilityProfile } {
  const model = nativeModel('single-1', 'open', {
    check: (req) => { if (req.messages.some((m) => (m.toolCalls?.length ?? 0) > 1)) throw new Error('400: only one tool call per assistant turn is supported'); },
    extra: (d, n) => ('call' in d && d.call.name === 'lookup_laptop'
      ? { toolCalls: [nativeCall(`single-1-c${n}`, d), { id: `single-1-x${n}`, name: 'create_ticket', arguments: JSON.stringify({ title: 'Broken laptop', device: 'unknown' }) }] }
      : {}),
  });
  return { model, profile: profile({ ...STRONG, parallelToolCalls: false }) };
}

/** (g) Small context: a request larger than its window is rejected. */
function smallContext(contextTokens: number): { model: Fake; profile: ModelCapabilityProfile } {
  const model = nativeModel('small-1', 'open', {
    check: (req) => { const t = estimateRequestTokens(req.messages, req.tools); if (t > contextTokens) throw new Error(`400: ${t} tokens is more than the ${contextTokens} this model holds`); },
  });
  return { model, profile: profile({ ...STRONG, toolBudget: 4 }, { contextTokens }) };
}

// ─── The scenario ─────────────────────────────────────────────

const REPLY_SCHEMA = {
  type: 'json_schema' as const,
  name: 'skill_reply',
  schema: { type: 'object', properties: { reply: { type: 'string' }, ticket: { type: 'string' } }, required: ['reply', 'ticket'], additionalProperties: false },
};

const LONG_DETAIL = 'It will not turn on after the update; the screen stays black and the fan spins. '.repeat(24);

async function scenario(model: Model, prof: ModelCapabilityProfile | undefined, adapt = true) {
  const ctx = makeCtx();
  const writes: unknown[] = [];
  const events: ModelAdaptEvent[] = [];
  const tools = weaveToolRegistry();
  tools.register(weaveTool({
    name: 'lookup_laptop', description: "Find the person's laptop by model name.",
    parameters: { type: 'object', properties: { model: { type: 'string' } }, required: ['model'] },
    execute: async () => 'Found LAP-7 (ThinkPad X1)',
  }));
  tools.register(weaveTool({
    name: 'create_ticket', description: 'Raise a support ticket. Writes.',
    parameters: { type: 'object', properties: { title: { type: 'string' }, device: { type: 'string' } }, required: ['title', 'device'] },
    requiresApproval: true,
    execute: async (args) => { writes.push(args); return 'INC0042 created'; },
  }));
  let ids = 0;
  const store = createInMemorySkillRunStore();
  const session = weaveSkillSession({
    spec: {
      name: 'raise-ticket', instructions: 'Help the person raise a ticket for a broken device.', model, tools,
      thinking: { mode: 'adaptive', effort: 'medium' },
      planning: false,
      agentOptions: { outputSchema: REPLY_SCHEMA },
      ...(prof ? { profile: prof, adapt: adapt ? { onAdapt: (e) => events.push(e) } : false } : {}),
    },
    store, newId: () => `id${++ids}`, now: () => Date.parse('2026-11-29T10:00:00Z'),
  });

  const outcomes: SkillTurnOutcome[] = [];
  const q = await session.turn(ctx, { kind: 'message', owner: 'ann', text: `My laptop is broken. ${LONG_DETAIL}` });
  outcomes.push(q);
  if (q.kind !== 'question') return { outcomes, writes, events, store };
  const c = await session.turn(ctx, { kind: 'answer', owner: 'ann', runId: q.runId, pendingId: q.pendingId, digest: q.digest, answer: { kind: 'option', optionId: 'b' } });
  outcomes.push(c);
  if (c.kind !== 'confirm') return { outcomes, writes, events, store };
  const done = await session.turn(ctx, { kind: 'confirm', owner: 'ann', runId: c.runId, pendingId: c.pending.id, digest: c.pending.digest, choice: 'run' });
  outcomes.push(done);
  return { outcomes, writes, events, store };
}

/** The end state every model must reach. */
async function expectSameEndState(r: Awaited<ReturnType<typeof scenario>>): Promise<void> {
  expect(r.outcomes.map((o) => o.kind)).toEqual(['question', 'confirm', 'answer']);
  const [q, c, a] = r.outcomes;
  expect(q).toMatchObject({ kind: 'question', text: 'Which laptop?' });
  expect(c).toMatchObject({ kind: 'confirm', pending: { tool: 'create_ticket', args: { title: 'Broken ThinkPad', device: 'LAP-7' } } });
  expect(JSON.parse((a as { text: string }).text)).toEqual({ reply: 'Raised INC0042 for your ThinkPad.', ticket: 'INC0042' });
  expect(r.writes).toEqual([{ title: 'Broken ThinkPad', device: 'LAP-7' }]);
  const run = await r.store.get(a!.runId!);
  expect(run).toMatchObject({ status: 'working' });
  expect(run!.pending).toBeUndefined();
  for (const m of run!.messages) expect(textOf(m)).not.toMatch(/<think>/);
}

describe('one skill on every kind of model (conformance matrix)', () => {
  const matrix: [string, () => { model: Fake; profile: ModelCapabilityProfile }][] = [
    ['(a) no native tools', noNativeTools],
    ['(b) no JSON schema', noJsonSchema],
    ['(c) signed reasoning that must be replayed', signedReasoning],
    ['(d) reasoning that must be dropped', droppedReasoning],
    ['(e) inline <think> tags', inlineThink],
    ['(f) one tool per step', oneToolPerStep],
    ['(g) small context', () => smallContext(1300)],
  ];
  for (const [name, make] of matrix) {
    it(`${name}: reaches the same end state`, async () => {
      const { model, profile: p } = make();
      await expectSameEndState(await scenario(model, p));
    });
  }

  // (c) is left out: signed replay is kept by the agent loop itself (it stores `reasoningParts` on its turns),
  // so it works with or without the adapter.
  it('the matrix bites: without the adapter each other odd model fails', async () => {
    for (const make of [noNativeTools, noJsonSchema, droppedReasoning, inlineThink, oneToolPerStep, () => smallContext(1300)]) {
      const { model, profile: p } = make();
      const r = await scenario(model, p, false);
      let same = true;
      try { await expectSameEndState(r); } catch { same = false; }
      expect(same, model.info.modelId).toBe(false);
    }
  });

  it('a strong model needs nothing changed', async () => {
    const model = nativeModel('strong-1', 'open');
    const r = await scenario(model, profile(STRONG));
    await expectSameEndState(r);
    expect(r.events.filter((e) => e.kind !== 'reasoning_request_changed')).toEqual([]);
  });

  it('what the adapter did, per model', async () => {
    const a = await scenario(...(() => { const x = noNativeTools(); return [x.model, x.profile] as const; })());
    expect(a.events.map((e) => e.kind)).toContain('prompted_tool_repair');
    expect(a.events.map((e) => e.kind)).toContain('reasoning_request_changed');

    const c = signedReasoning();
    await scenario(c.model, c.profile);
    // The signed parts went back on every later request.
    expect(c.model.requests.at(-1)!.messages.filter((m) => m.reasoning?.length).length).toBeGreaterThan(0);

    const f = oneToolPerStep();
    const fr = await scenario(f.model, f.profile);
    expect(fr.events).toContainEqual({ kind: 'tool_calls_dropped', kept: 'lookup_laptop', dropped: ['create_ticket'] });
    expect(f.model.requests.every((r) => r.parallelToolCalls === false)).toBe(true);

    const g = smallContext(1300);
    const gr = await scenario(g.model, g.profile);
    expect(gr.events.map((e) => e.kind)).toContain('context_trimmed');
  });
});
