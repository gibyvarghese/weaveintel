/**
 * @weaveintel/agents — One agent, any model: adapting a model to what it can do
 *
 * `adaptModelForAgent(model, profile)` wraps a model so the agent loop (`weaveAgent`, skill sessions) can treat
 * every model the same way. It reads the agent part of the model's profile (`agenticOf`, which fails closed to the
 * weakest agent when nothing is known) and changes the request and the response to fit:
 *
 *   Tools        `native`: passed through. `prompted` (or `none` while tools are asked for): the tools are written
 *                into the system prompt and the model is asked for exactly ONE fenced JSON tool call, or its answer.
 *                The reply is parsed and its arguments checked against the tool's JSON schema. One repair round
 *                trip on a bad call; if it is still bad, the reply becomes a plain answer that asks the person —
 *                a call is never invented. Earlier tool calls and tool results in the history are written as text,
 *                because such a model cannot read them in their native form. The agent loop still sees normal
 *                `toolCalls`, so nothing else changes.
 *   One call     When `parallelToolCalls` is false the request says so, and if the model still returns several
 *                calls only the first is kept (the rest are reported through `onAdapt` and the audit log).
 *   Structured   A request for a JSON schema on a model that only has JSON mode, or only a prompt, is downgraded
 *                (`structuredFallbackRequest`), the answer read out of the text and validated; one repair; a
 *                `StructuredAnswerError` if it is still not valid.
 *   Reasoning    `request.reasoning` is moved to what the model's control supports (`none`: dropped; `always`: an
 *                `off` is ignored; a budget becomes an effort level and back). Earlier reasoning on messages is
 *                sent back only when the model's replay is `signed`, and only the parts from this provider and
 *                model; for `drop` and `none` it is never sent and never kept from a response. Inline `<think>`
 *                blocks are stripped from the text.
 *   Context      With a known context size, the oldest turns are left out (whole turns, the system prompt and the
 *                latest message always kept) so the request fits.
 *
 * The safety checks of the loop (confirmation, provenance, quarantine) never depend on any of this: a weak model
 * gets the same guarantees, it just gets more help to use them.
 */

import { randomUUID } from 'node:crypto';
import type {
  ExecutionContext,
  JsonSchema,
  Message,
  Model,
  ModelCapabilityProfile,
  ModelRequest,
  ModelResponse,
  ModelStream,
  ReasoningRequest,
  ToolCall,
  ToolDefinition,
} from '@weaveintel/core';
import {
  agenticOf,
  jsonFromText,
  replayableReasoning,
  splitThinkTags,
  structuredFallbackRequest,
  StructuredAnswerError,
  weaveAudit,
  withSystemText,
} from '@weaveintel/core';
import { validateJsonSchema } from '@weaveintel/guardrails';

/** Something the adapter changed, for logs and tests. */
export type ModelAdaptEvent =
  | { readonly kind: 'tool_calls_dropped'; readonly kept: string; readonly dropped: readonly string[] }
  | { readonly kind: 'prompted_tool_repair'; readonly problem: string }
  | { readonly kind: 'prompted_tool_unusable'; readonly problem: string }
  | { readonly kind: 'structured_repair'; readonly problems: readonly string[] }
  | { readonly kind: 'reasoning_request_changed'; readonly from?: ReasoningRequest; readonly to?: ReasoningRequest }
  | { readonly kind: 'reasoning_withheld'; readonly parts: number }
  | { readonly kind: 'context_trimmed'; readonly droppedMessages: number };

export interface AdaptModelOptions {
  /** Told of every change the adapter makes. */
  readonly onAdapt?: (event: ModelAdaptEvent) => void;
  /** The plain answer used when a prompted model's tool call is still unusable after the repair. */
  readonly unusableCallText?: string;
  /** Share of the context window a request may use (default 0.85); the rest is room for the answer. */
  readonly contextShare?: number;
}

type Agentic = ReturnType<typeof agenticOf>;

const DEFAULT_UNUSABLE = 'I could not work out the next step from that. Could you tell me a bit more about what you want me to do?';

// ─── Reasoning ───────────────────────────────────────────────

const EFFORT_BUDGET: Record<'low' | 'medium' | 'high', number> = { low: 2048, medium: 8192, high: 24576 };

/** The reasoning request a model with this control should get (undefined = send none). */
export function adaptReasoningRequest(r: ReasoningRequest | undefined, control: Agentic['reasoningControl']): ReasoningRequest | undefined {
  if (!r) return undefined;
  switch (control) {
    case 'none':
      return undefined;
    case 'always':
      return r.mode === 'off' ? undefined : r;
    case 'budget':
      if (r.mode === 'on' && r.budgetTokens === undefined) return { ...r, budgetTokens: EFFORT_BUDGET[r.effort ?? 'medium'] };
      return r;
    case 'effort':
      if (r.mode === 'on' && r.effort === undefined && r.budgetTokens !== undefined) {
        return { ...r, effort: r.budgetTokens <= 4096 ? 'low' : r.budgetTokens <= 16384 ? 'medium' : 'high' };
      }
      return r;
    case 'adaptive':
      return r;
  }
}

/** Messages with earlier reasoning kept only where this model may be handed it back. */
function replayFilter(messages: readonly Message[], provider: string, modelId: string, replay: Agentic['reasoningReplay']): { messages: Message[]; withheld: number } {
  let withheld = 0;
  const out = messages.map((m) => {
    if (!m.reasoning || m.reasoning.length === 0) return m;
    const keep = replayableReasoning(m.reasoning, provider, modelId, replay);
    withheld += m.reasoning.length - keep.length;
    const { reasoning: _r, ...rest } = m;
    return keep.length > 0 ? { ...rest, reasoning: keep } : rest;
  });
  return { messages: out, withheld };
}

// ─── Prompted tools ──────────────────────────────────────────

/** The system text that teaches a model without native tools how to call one. */
export function promptedToolInstructions(tools: readonly ToolDefinition[], choice: ModelRequest['toolChoice']): string {
  const lines = tools.map((t) => `- ${t.name}: ${t.description.replace(/\s+/g, ' ').trim()}\n  arguments (JSON schema): ${JSON.stringify(t.parameters)}`);
  const must = choice === 'required' ? '\nYou must call one of the tools now.'
    : typeof choice === 'object' ? `\nCall the tool ${choice.name} now.` : '';
  return [
    'You can use the tools below. To use one, reply with ONLY this block and nothing else:',
    '```json',
    '{"tool": "<tool name>", "arguments": { ... }}',
    '```',
    'Call one tool per reply, then wait: its result comes back in the next message. Use only the tools listed, with arguments that match their schema. Never make up a value the person has not given you; ask them instead.',
    'When you are ready to answer the person, reply with ```json {"answer": "<your reply>"}``` or simply write your reply in plain words, with no tool block.',
    `Tools:\n${lines.join('\n')}${must}`,
  ].join('\n');
}

function argsOf(call: ToolCall): unknown {
  try { return JSON.parse(call.arguments || '{}'); } catch { return call.arguments; }
}

/** The history as text, for a model that cannot read native tool calls and tool results. */
export function toolTurnsAsText(messages: readonly Message[]): Message[] {
  const names = new Map<string, string>();
  const out: Message[] = [];
  for (const m of messages) {
    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      for (const tc of m.toolCalls) names.set(tc.id, tc.name);
      const said = typeof m.content === 'string' ? m.content.trim() : '';
      const blocks = m.toolCalls.map((tc) => `\`\`\`json\n${JSON.stringify({ tool: tc.name, arguments: argsOf(tc) })}\n\`\`\``);
      out.push({ role: 'assistant', content: [said, ...blocks].filter((s) => s !== '').join('\n') });
      continue;
    }
    if (m.role === 'tool') {
      const name = (m.toolCallId && names.get(m.toolCallId)) || m.name || 'the tool';
      const body = typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join('\n');
      out.push({ role: 'user', content: `Result of ${name}:\n${body}` });
      continue;
    }
    if (m.toolCalls || m.toolCallId) {
      const { toolCalls: _t, toolCallId: _i, ...rest } = m;
      out.push(rest);
      continue;
    }
    out.push(m);
  }
  return out;
}

/** What a prompted model's reply means. */
export type PromptedReply =
  | { readonly kind: 'answer'; readonly text: string }
  | { readonly kind: 'call'; readonly name: string; readonly args: unknown; readonly dropped: readonly string[] }
  | { readonly kind: 'invalid'; readonly problem: string };

/** Read a prompted model's reply: one tool call (checked against its schema), an answer, or what is wrong with it. */
export function readPromptedReply(raw: string, tools: readonly ToolDefinition[]): PromptedReply {
  const text = splitThinkTags(raw).text;
  const blocks = [...text.matchAll(/```[a-zA-Z_]*\s*\n?([\s\S]*?)```/g)].map((m) => (m[1] ?? '').trim()).filter((b) => b !== '');
  const trimmed = text.trim();
  if (blocks.length === 0 && /^[[{]/.test(trimmed)) blocks.push(trimmed);
  if (blocks.length === 0) return { kind: 'answer', text: trimmed };

  const values: unknown[] = [];
  for (const b of blocks) {
    const j = jsonFromText(b);
    if (!j.ok) return { kind: 'invalid', problem: 'the block is not valid JSON' };
    if (Array.isArray(j.value)) values.push(...j.value); else values.push(j.value);
  }
  const calls = values.filter((v): v is Record<string, unknown> => typeof v === 'object' && v !== null && (typeof (v as Record<string, unknown>)['tool'] === 'string' || typeof (v as Record<string, unknown>)['name'] === 'string'));
  if (calls.length === 0) {
    const ans = values.find((v): v is Record<string, unknown> => typeof v === 'object' && v !== null && typeof (v as Record<string, unknown>)['answer'] === 'string');
    if (ans) return { kind: 'answer', text: String(ans['answer']).trim() };
    // JSON that is neither a call nor an answer wrapper (for example a structured answer): the text is the answer.
    return { kind: 'answer', text: blocks.length === 1 && values.length === 1 ? JSON.stringify(values[0]) : trimmed };
  }
  const first = calls[0]!;
  const name = String(first['tool'] ?? first['name']);
  const def = tools.find((t) => t.name === name);
  if (!def) return { kind: 'invalid', problem: `there is no tool named ${JSON.stringify(name.slice(0, 80))}; the tools are ${tools.map((t) => t.name).join(', ')}` };
  let args: unknown = first['arguments'] ?? first['args'] ?? first['parameters'] ?? first['input'] ?? {};
  if (typeof args === 'string') {
    const j = jsonFromText(args);
    if (!j.ok) return { kind: 'invalid', problem: `the arguments of ${name} are not a JSON object` };
    args = j.value;
  }
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return { kind: 'invalid', problem: `the arguments of ${name} must be a JSON object` };
  const check = validateJsonSchema(args, def.parameters as JsonSchema);
  if (!check.valid) {
    return { kind: 'invalid', problem: `the arguments of ${name} do not match its schema: ${check.errors.slice(0, 5).map((e) => `${e.path || '(top)'} ${e.message}`).join('; ')}` };
  }
  return { kind: 'call', name, args, dropped: calls.slice(1).map((c) => String(c['tool'] ?? c['name'])) };
}

// ─── Context ────────────────────────────────────────────────

/** A rough token count (about four characters a token). */
export function estimateRequestTokens(messages: readonly Message[], tools?: readonly ToolDefinition[]): number {
  let chars = 0;
  for (const m of messages) chars += (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content).length) + (m.toolCalls ? JSON.stringify(m.toolCalls).length : 0) + 8;
  if (tools) chars += JSON.stringify(tools).length;
  return Math.ceil(chars / 4);
}

/**
 * Leave out the oldest turns until the request fits `budget` tokens. A turn starts at a user message, so a tool
 * call is never separated from its result. System messages and the latest turn are always kept.
 */
export function fitToContext(messages: readonly Message[], budget: number, tools?: readonly ToolDefinition[]): { messages: Message[]; dropped: number } {
  const system = messages.filter((m) => m.role === 'system');
  let rest = messages.filter((m) => m.role !== 'system');
  let dropped = 0;
  while (estimateRequestTokens([...system, ...rest], tools) > budget) {
    let next = rest.findIndex((m, i) => i > 0 && m.role === 'user');
    if (next < 0) break;
    // Never start on a tool result, and never cut a call off from its result.
    while (next < rest.length && rest[next]!.role === 'tool') next++;
    if (next >= rest.length) break;
    dropped += next;
    rest = rest.slice(next);
  }
  if (dropped === 0) return { messages: [...messages], dropped };
  const note: Message = { role: 'system', content: `(${dropped} earlier messages were left out to fit the model's context.)` };
  return { messages: [...system, note, ...rest], dropped };
}

// ─── The wrapper ─────────────────────────────────────────────

const usageSum = (a: ModelResponse['usage'], b: ModelResponse['usage']): ModelResponse['usage'] => ({
  promptTokens: a.promptTokens + b.promptTokens,
  completionTokens: a.completionTokens + b.completionTokens,
  totalTokens: a.totalTokens + b.totalTokens,
});

/**
 * Wrap a model so an agent can use it whatever it supports. `profile` is the model's capability profile; with no
 * profile (or no `agentic` part) the model is treated as the weakest agent.
 */
export function adaptModelForAgent(model: Model, profile: Pick<ModelCapabilityProfile, 'agentic' | 'contextTokens'> | undefined, opts: AdaptModelOptions = {}): Model {
  const a = agenticOf(profile);
  const tell = (e: ModelAdaptEvent): void => { opts.onAdapt?.(e); };
  const provider = model.info.provider;
  const modelId = model.info.modelId;

  /** The request with reasoning, replay, one-call and context rules applied (tools and structure untouched). */
  function baseRequest(req: ModelRequest): ModelRequest {
    let out: ModelRequest = req;
    const reasoning = adaptReasoningRequest(req.reasoning, a.reasoningControl);
    if (reasoning !== req.reasoning) {
      tell({ kind: 'reasoning_request_changed', ...(req.reasoning ? { from: req.reasoning } : {}), ...(reasoning ? { to: reasoning } : {}) });
      const { reasoning: _r, ...rest } = out;
      out = reasoning ? { ...rest, reasoning } : rest;
    }
    const replay = replayFilter(out.messages, provider, modelId, a.reasoningReplay);
    if (replay.withheld > 0) tell({ kind: 'reasoning_withheld', parts: replay.withheld });
    out = { ...out, messages: replay.messages };
    if (out.tools && out.tools.length > 0 && !a.parallelToolCalls) out = { ...out, parallelToolCalls: false };
    return out;
  }

  function fit(req: ModelRequest): ModelRequest {
    const ctxTokens = profile?.contextTokens;
    if (!ctxTokens) return req;
    const budget = Math.floor(ctxTokens * (opts.contextShare ?? 0.85)) - (req.maxTokens ?? 0);
    const r = fitToContext(req.messages, Math.max(1, budget), req.tools);
    if (r.dropped === 0) return req;
    tell({ kind: 'context_trimmed', droppedMessages: r.dropped });
    return { ...req, messages: r.messages };
  }

  /** The response with reasoning kept only when it may be replayed, and inline thinking stripped. */
  function cleanResponse(res: ModelResponse): ModelResponse {
    let out = res;
    if (out.reasoningParts && a.reasoningReplay !== 'signed') {
      const { reasoningParts: _p, ...rest } = out;
      out = rest;
    }
    if (a.inlineThinkTags && typeof out.content === 'string' && /<\/?think>/.test(out.content)) {
      const s = splitThinkTags(out.content);
      out = { ...out, content: s.text, ...(s.thinking ? { reasoning: [out.reasoning, s.thinking].filter(Boolean).join('\n\n') } : {}) };
    }
    return out;
  }

  /** Keep the first call when the model may make only one per step. */
  function oneCall(ctx: ExecutionContext, res: ModelResponse): ModelResponse {
    if (a.parallelToolCalls || !res.toolCalls || res.toolCalls.length <= 1) return res;
    const [kept, ...rest] = res.toolCalls;
    const dropped = rest.map((c) => c.name);
    tell({ kind: 'tool_calls_dropped', kept: kept!.name, dropped });
    void weaveAudit(ctx, { action: 'agent.model.tool_calls_dropped', outcome: 'success', resource: modelId, details: { kept: kept!.name, dropped } });
    return { ...res, toolCalls: [kept!] };
  }

  async function generateStructured(ctx: ExecutionContext, req: ModelRequest): Promise<ModelResponse> {
    const rf = req.responseFormat;
    const needs = rf && a.structured !== 'json_schema' && !(rf.type === 'json_object' && a.structured === 'json_object');
    if (!needs) return cleanResponse(await model.generate(ctx, req));
    const down = structuredFallbackRequest(req, a.structured);
    const check = (text: string): { ok: true; value: unknown } | { ok: false; problems: string[] } => {
      const j = jsonFromText(text);
      if (!j.ok) return { ok: false, problems: ['the answer is not JSON'] };
      if (rf!.type === 'json_schema' && rf!.schema) {
        const v = validateJsonSchema(j.value, rf!.schema);
        if (!v.valid) return { ok: false, problems: v.errors.slice(0, 8).map((e) => `${e.path || '(top)'} ${e.message}`) };
      }
      return { ok: true, value: j.value };
    };
    let res = cleanResponse(await model.generate(ctx, down));
    if (res.toolCalls && res.toolCalls.length > 0) return res;
    let c = check(res.content);
    if (!c.ok) {
      tell({ kind: 'structured_repair', problems: c.problems });
      const again = cleanResponse(await model.generate(ctx, {
        ...down,
        messages: [...down.messages, { role: 'assistant', content: res.content }, { role: 'user', content: `That answer is not valid: ${c.problems.join('; ')}. Answer again with the corrected JSON only.` }],
      }));
      if (again.toolCalls && again.toolCalls.length > 0) return again;
      const c2 = check(again.content);
      if (!c2.ok) throw new StructuredAnswerError({ message: `The model's answer did not match ${rf!.name ? `"${rf!.name}"` : 'the requested JSON'} after one repair.`, problems: c2.problems, provider, answer: again.content });
      res = { ...again, usage: usageSum(res.usage, again.usage) };
      c = c2;
    }
    return { ...res, content: JSON.stringify(c.value) };
  }

  async function generatePrompted(ctx: ExecutionContext, req: ModelRequest): Promise<ModelResponse> {
    const tools = req.tools ?? [];
    const { tools: _t, toolChoice: _c, parallelToolCalls: _p, ...rest } = req;
    const messages = withSystemText(toolTurnsAsText(req.messages), promptedToolInstructions(tools, req.toolChoice));
    const preq: ModelRequest = { ...rest, messages };
    const ask = async (r: ModelRequest): Promise<ModelResponse> => cleanResponse(await model.generate(ctx, structuredFallbackRequest(r, a.structured)));

    const toResponse = (res: ModelResponse, reply: PromptedReply & { kind: 'call' }): ModelResponse => {
      if (reply.dropped.length > 0) {
        tell({ kind: 'tool_calls_dropped', kept: reply.name, dropped: reply.dropped });
        void weaveAudit(ctx, { action: 'agent.model.tool_calls_dropped', outcome: 'success', resource: modelId, details: { kept: reply.name, dropped: reply.dropped } });
      }
      const { content: _x, ...r } = res;
      return { ...r, content: '', finishReason: 'tool_calls', toolCalls: [{ id: `call_${randomUUID().replace(/-/g, '').slice(0, 16)}`, name: reply.name, arguments: JSON.stringify(reply.args) }] };
    };

    const first = await ask(preq);
    let reply = readPromptedReply(first.content, tools);
    if (reply.kind === 'call') return toResponse(first, reply);
    if (reply.kind === 'answer') return { ...first, content: reply.text, finishReason: first.finishReason === 'tool_calls' ? 'stop' : first.finishReason };

    tell({ kind: 'prompted_tool_repair', problem: reply.problem });
    const second = await ask({
      ...preq,
      messages: [...preq.messages, { role: 'assistant', content: first.content }, { role: 'user', content: `That tool call cannot be used: ${reply.problem}. Reply with ONE corrected \`\`\`json {"tool": ..., "arguments": ...}\`\`\` block, or, if you need something from the person, ask them in plain words.` }],
    });
    const usage = usageSum(first.usage, second.usage);
    reply = readPromptedReply(second.content, tools);
    if (reply.kind === 'call') return toResponse({ ...second, usage }, reply);
    if (reply.kind === 'answer') return { ...second, usage, content: reply.text, finishReason: 'stop' };
    tell({ kind: 'prompted_tool_unusable', problem: reply.problem });
    void weaveAudit(ctx, { action: 'agent.model.prompted_tool_unusable', outcome: 'failure', resource: modelId, details: { problem: reply.problem } });
    return { ...second, usage, content: opts.unusableCallText ?? DEFAULT_UNUSABLE, finishReason: 'stop' };
  }

  const prompted = (req: ModelRequest): boolean => (req.tools?.length ?? 0) > 0 && req.toolChoice !== 'none' && a.toolCalling !== 'native';

  const wrapped: Model = {
    info: model.info,
    capabilities: model.capabilities,
    hasCapability: (id) => model.hasCapability(id),
    async generate(ctx, request) {
      const req = fit(baseRequest(request));
      if (prompted(req)) return generatePrompted(ctx, req);
      return oneCall(ctx, await generateStructured(ctx, req));
    },
  };
  // Streaming passes through only where nothing must be read from the whole answer first.
  const streamable = model.stream && a.toolCalling === 'native' && !a.inlineThinkTags;
  if (streamable) {
    (wrapped as { stream?: Model['stream'] }).stream = (ctx: ExecutionContext, request: ModelRequest): ModelStream => {
      const req = fit(baseRequest(request));
      if (prompted(req) || (req.responseFormat && a.structured !== 'json_schema')) {
        return (async function* () {
          const res = await wrapped.generate(ctx, req);
          if (res.content) yield { type: 'text' as const, text: res.content };
          for (const tc of res.toolCalls ?? []) yield { type: 'tool_call' as const, toolCall: tc };
          for (const p of res.reasoningParts ?? []) yield { type: 'reasoning' as const, reasoningPart: p };
          yield { type: 'usage' as const, usage: res.usage };
          yield { type: 'done' as const };
        })();
      }
      const inner = model.stream!(ctx, req);
      const signed = a.reasoningReplay === 'signed';
      const single = !a.parallelToolCalls;
      return (async function* () {
        let calls = 0;
        let dropping = false;
        for await (const chunk of inner) {
          if (chunk.reasoningPart && !signed) {
            const { reasoningPart: _p, ...rest } = chunk;
            if (rest.type === 'reasoning' && !rest.reasoning) continue;
            yield rest;
            continue;
          }
          if (single && chunk.type === 'tool_call' && chunk.toolCall) {
            if (chunk.toolCall.id && chunk.toolCall.name) { calls++; dropping = calls > 1; if (dropping) tell({ kind: 'tool_calls_dropped', kept: '(first)', dropped: [chunk.toolCall.name] }); }
            if (dropping) continue;
          }
          yield chunk;
        }
      })();
    };
  }
  return wrapped;
}
