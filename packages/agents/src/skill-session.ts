/**
 * @weaveintel/agents — Skill sessions: one agent conversation with a person, carried across requests
 *
 * A SKILL is instructions + tools + a model (+ thinking, planning, reflection, verification). A SESSION
 * runs it as an agent, one TURN per request, and keeps its state in a store between turns:
 *
 *   turn = load the run → check the person → append their message, answer or tap → run `weaveAgent`
 *          (with `ask_person`, `handoff` and, when asked, `plan` added) → end in exactly ONE outcome:
 *
 *     answer     the agent replied; the run stays open for the next message          (A2A: working)
 *     question   the agent asked the person one typed question                     (input-required)
 *     confirm    a write is waiting for the person's confirmation                  (input-required)
 *     completed  the run is finished (handed to another skill, or `completeOnAnswer`)   (completed)
 *     failed     the turn could not run (not found, busy, stale, max steps, error)       (failed)
 *
 * Rules it keeps (OpenAI Agents SDK RunState, LangGraph interrupt/resume, MCP elicitation, A2A):
 *   - The person's identity comes from the caller (the session), never from a message. Another person
 *     cannot see or resume a run: it is "not found" for them.
 *   - A resume names the pending item's id AND digest, and the item is consumed atomically (a
 *     compare-and-set on the run's version): a second resume of the same item fails, never runs twice.
 *   - A write never runs on words: only an explicit `run` tap, for the exact digest, before expiry. A
 *     plain message while a write waits is a change request; a message while a question waits is the
 *     typed answer.
 *   - A declined, changed, expired, held or refused write is never reported to the model as success.
 *   - Every save is compare-and-set; a turn holds a short lease so two requests on one run don't race.
 *
 * Any model: thinking is passed as the typed `ModelRequest.reasoning` (each provider maps it to its own wire).
 * Give the spec the model's capability `profile` and the session adapts to it: the model is wrapped with
 * `adaptModelForAgent` (prompted tools, one call per step, structured fallback, reasoning replay), the
 * tools offered directly are capped at the profile's tool budget (the rest behind `deferTools`, e.g. a
 * `find_tools` registry), and a model that cannot be asked to think gets the `plan` tool by default.
 */

import { randomUUID } from 'node:crypto';
import type { ExecutionContext, Message, Model, ModelCapabilityProfile, ReasoningRequest, Tool, ToolInput, ToolOutput, ToolRegistry } from '@weaveintel/core';
import { agenticOf, weaveTool } from '@weaveintel/core';
import { adaptModelForAgent, type AdaptModelOptions } from './model-adapter.js';
import { weaveAgent, type ToolCallingAgentOptions } from './agent.js';
import { EndTurnSignal, endTurnOf } from './end-turn.js';
import {
  answerFits,
  answerToText,
  canonicalJson,
  changeText,
  confirmDecision,
  createAskPersonTool,
  createHandoffTool,
  createPendingToolCall,
  declinedText,
  digestToolCall,
  expiredText,
  heldForConfirmationText,
  runConfirmedToolCall,
  DEFAULT_CONFIRM_TTL_MS,
  type AskPayload,
  type ConfirmChoice,
  type ConfirmWrapper,
  type HandoffPayload,
  type PendingToolCall,
  type PersonAnswer,
  type PersonQuestion,
} from './person-tools.js';

type Row = Record<string, unknown>;

// ─── Run state ───────────────────────────────────────────────

/** A2A-style run states. `working` = open, waiting for the person's next message. */
export type SkillRunStatus = 'working' | 'input_required' | 'confirm_required' | 'completed' | 'failed' | 'canceled';

/** The one thing a run waits for. */
export type SkillRunPending =
  | { readonly kind: 'question'; readonly id: string; readonly digest: string; readonly question: PersonQuestion }
  | { readonly kind: 'confirm'; readonly id: string; readonly digest: string; readonly call: PendingToolCall };

/** A value the run has seen, and where it came from (for provenance checks the host may make). */
export interface SeenValue {
  readonly value: string;
  readonly source: 'person' | 'tool';
  /** The tool that produced it, or the question id the person answered. */
  readonly via: string;
  readonly label?: string;
}

/** One conversation of one person with one skill, as stored between turns. Plain JSON. */
export interface SkillRun {
  readonly id: string;
  /** Who the run belongs to (from the session). */
  readonly owner: string;
  readonly skill: string;
  readonly status: SkillRunStatus;
  /** The agent's conversation, without the system prompt (rebuilt each turn from the spec). */
  readonly messages: readonly Message[];
  readonly seen: readonly SeenValue[];
  readonly pending?: SkillRunPending;
  /** The agent's current plan, when planning is on. */
  readonly plan?: readonly string[];
  readonly handoff?: { readonly target: string; readonly reason: string };
  /** Bumped by every save; the compare-and-set key. */
  readonly version: number;
  /** A turn holds the run until this time (ms since the epoch). */
  readonly leaseUntil?: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * The run-state store port. Implement it over any database: `save` must be an atomic compare-and-set
 * on `version` (for SQL: `UPDATE … SET …, version = $new WHERE id = $id AND version = $expected`).
 */
export interface SkillRunStore {
  get(runId: string): Promise<SkillRun | undefined>;
  /** Insert a new run; false when the id is taken. */
  create(run: SkillRun): Promise<boolean>;
  /** Replace the run only when the stored version equals `expectedVersion`; false otherwise. */
  save(run: SkillRun, expectedVersion: number): Promise<boolean>;
}

/** An in-memory `SkillRunStore` (tests, examples, single-process hosts). Stores deep copies. */
export function createInMemorySkillRunStore(): SkillRunStore & { readonly size: () => number } {
  const runs = new Map<string, SkillRun>();
  const copy = (r: SkillRun): SkillRun => JSON.parse(JSON.stringify(r)) as SkillRun;
  return {
    size: () => runs.size,
    async get(id) { const r = runs.get(id); return r ? copy(r) : undefined; },
    async create(run) { if (runs.has(run.id)) return false; runs.set(run.id, copy(run)); return true; },
    async save(run, expected) {
      const cur = runs.get(run.id);
      if (!cur || cur.version !== expected) return false;
      runs.set(run.id, copy(run));
      return true;
    },
  };
}

// ─── Skill spec ──────────────────────────────────────────────

/** Thinking, provider-neutral. `adaptive` lets the model decide how much to think (Anthropic 4.6+). */
export type SkillThinking =
  | { readonly mode: 'adaptive'; readonly effort?: 'low' | 'medium' | 'high'; readonly display?: 'summarized' | 'omitted' }
  | { readonly mode: 'budget'; readonly budgetTokens: number; readonly effort?: 'low' | 'medium' | 'high'; readonly display?: 'summarized' | 'omitted' }
  | { readonly mode: 'off' };

/** A call the model made to one of the skill's tools. */
export interface SkillToolCall {
  readonly tool: Tool;
  readonly args: Readonly<Row>;
}

export interface SkillSessionSpec {
  /** The skill's name (stored on the run). */
  readonly name: string;
  /** The skill's instructions: the system prompt. */
  readonly instructions: string;
  readonly model: Model;
  /**
   * The model's capability profile. When given, the model is adapted to it (`adaptModelForAgent`), the direct
   * tool limit is capped at its tool budget, and planning is on by default for a model with no thinking control.
   */
  readonly profile?: ModelCapabilityProfile;
  /** Options for the adapter (only with `profile`). `false` uses the model as it is. */
  readonly adapt?: AdaptModelOptions | false;
  /** The skill's tools. Read live: a tool registered mid-run (e.g. by `find_tools`) is offered next step. */
  readonly tools?: ToolRegistry;
  /** The most skill tools offered directly. Capped at the profile's `toolBudget`. Applied through `deferTools`. */
  readonly directToolLimit?: number;
  /**
   * How to offer more tools than the direct limit: given the skill's tools and the limit, return the registry the
   * agent sees (for example `createDeferredToolRegistry(allowed, { directLimit })` from `@weaveintel/tools`, which
   * offers `find_tools` beyond the limit). Without it every tool is offered.
   */
  readonly deferTools?: (allowed: ToolRegistry, directLimit: number) => ToolRegistry;
  /** Default 12. */
  readonly maxSteps?: number;
  readonly thinking?: SkillThinking;
  /** Output token cap per model call (raised to fit a thinking budget). */
  readonly maxTokens?: number;
  /** Extra provider request metadata, merged under the thinking keys. */
  readonly modelMetadata?: Readonly<Row>;
  /**
   * Planning: adds a `plan` tool and tells the model to write its steps before acting and revise them
   * when something fails. The plan is kept on the run across turns. Default: on when the profile says the
   * model's thinking cannot be controlled (`reasoningControl: 'none'`), otherwise off.
   */
  readonly planning?: boolean;
  /** Reflection (self-critique → revise) on each final answer; passed to `weaveAgent`. */
  readonly reflect?: ToolCallingAgentOptions['reflect'];
  /** Verification (verify → regenerate) on each final answer; passed to `weaveAgent`. */
  readonly verify?: ToolCallingAgentOptions['verify'];
  readonly contextManagement?: ToolCallingAgentOptions['contextManagement'];
  /** Where `handoff` may send the conversation. No targets → no handoff tool. */
  readonly handoffTargets?: readonly string[] | (() => readonly string[] | Promise<readonly string[]>);
  readonly confirmation?: {
    /** Hold the call for confirmation BEFORE running it. Default: `tool.schema.requiresApproval === true`. */
    readonly before?: (call: SkillToolCall) => boolean;
    /** The host's "needs confirmation" signal: the tool ran and answered that it did not act yet. */
    readonly after?: (call: SkillToolCall & { readonly output: ToolOutput }) => boolean;
    /** Marks the one confirmed dispatch (the host's evidence of the person's tap). Default: run directly. */
    readonly wrap?: ConfirmWrapper;
    /** Default 30 minutes. */
    readonly ttlMs?: number;
  };
  /** What a tool's answer revealed, kept on the run as seen values (for the host's provenance checks). */
  readonly seen?: (call: SkillToolCall & { readonly output: ToolOutput }) => readonly SeenValue[];
  /** One-shot skills: the first answer completes the run. Default false (the run stays open). */
  readonly completeOnAnswer?: boolean;
  /** Anything else for `weaveAgent` (bus, policy, guardrail options, …). The session's own fields win. */
  readonly agentOptions?: Omit<ToolCallingAgentOptions, 'model' | 'tools' | 'systemPrompt'>;
}

// ─── Turns ───────────────────────────────────────────────────

/** One turn's input. `owner` is the person, from the session. */
export type SkillTurnInput =
  | { readonly kind: 'message'; readonly owner: string; readonly runId?: string; readonly text: string }
  | { readonly kind: 'answer'; readonly owner: string; readonly runId: string; readonly pendingId: string; readonly digest: string; readonly answer: PersonAnswer }
  | { readonly kind: 'confirm'; readonly owner: string; readonly runId: string; readonly pendingId: string; readonly digest: string; readonly choice: ConfirmChoice; readonly note?: string };

export type SkillTurnFailure = 'not_found' | 'closed' | 'busy' | 'conflict' | 'stale' | 'invalid_answer' | 'max_steps' | 'guardrail_denied' | 'error';

/** Exactly one per turn. */
export type SkillTurnOutcome =
  | { readonly kind: 'answer'; readonly runId: string; readonly text: string }
  | { readonly kind: 'question'; readonly runId: string; readonly text: string; readonly question: PersonQuestion; readonly pendingId: string; readonly digest: string }
  | { readonly kind: 'confirm'; readonly runId: string; readonly text: string; readonly pending: PendingToolCall }
  | { readonly kind: 'completed'; readonly runId: string; readonly text: string; readonly handoff?: { readonly target: string; readonly reason: string } }
  | { readonly kind: 'failed'; readonly runId?: string; readonly code: SkillTurnFailure; readonly text: string };

export interface SkillSessionOptions {
  readonly spec: SkillSessionSpec;
  readonly store: SkillRunStore;
  readonly newId?: () => string;
  /** Ms since the epoch. */
  readonly now?: () => number;
  /** How long a turn holds the run (default 2 minutes). */
  readonly leaseMs?: number;
}

export interface SkillSession {
  turn(ctx: ExecutionContext, input: SkillTurnInput): Promise<SkillTurnOutcome>;
}

/** The typed reasoning request for a thinking config. */
export function thinkingReasoning(thinking: SkillThinking | undefined): ReasoningRequest | undefined {
  if (!thinking) return undefined;
  const summary = thinking.mode !== 'off' && thinking.display === 'summarized' ? { summary: true } : {};
  if (thinking.mode === 'off') return { mode: 'off' };
  if (thinking.mode === 'adaptive') return { mode: 'auto', ...(thinking.effort ? { effort: thinking.effort } : {}), ...summary };
  return { mode: 'on', budgetTokens: thinking.budgetTokens, ...(thinking.effort ? { effort: thinking.effort } : {}), ...summary };
}

/**
 * The request options a session sends with every model call: the typed `reasoning`, room for it in `maxTokens`,
 * and the spec's extra metadata.
 */
export function skillModelOptions(thinking: SkillThinking | undefined, maxTokens?: number, extra?: Readonly<Row>): ToolCallingAgentOptions['modelOptions'] {
  const reasoning = thinkingReasoning(thinking);
  let tokens = maxTokens;
  if (thinking && thinking.mode !== 'off') tokens = Math.max(tokens ?? 0, thinking.mode === 'budget' ? thinking.budgetTokens + 4096 : 16000);
  const hasMeta = extra !== undefined && Object.keys(extra).length > 0;
  if (!reasoning && !hasMeta && tokens === undefined) return undefined;
  return { ...(reasoning ? { reasoning } : {}), ...(hasMeta ? { metadata: { ...extra } } : {}), ...(tokens !== undefined ? { maxTokens: tokens } : {}) };
}

/** The direct tool limit: the spec's, capped at the profile's tool budget (undefined = no limit). */
export function skillDirectToolLimit(spec: Pick<SkillSessionSpec, 'directToolLimit' | 'profile'>): number | undefined {
  const limits = [spec.directToolLimit, spec.profile ? agenticOf(spec.profile).toolBudget : undefined].filter((n): n is number => typeof n === 'number' && n > 0);
  return limits.length > 0 ? Math.min(...limits) : undefined;
}

/**
 * The provider request options for a thinking config as provider `metadata` (`thinking`, `reasoningEffort`).
 * Kept for hosts whose providers still read metadata; sessions now send the typed `reasoning` (`skillModelOptions`).
 */
export function thinkingModelOptions(thinking: SkillThinking | undefined, maxTokens?: number, extra?: Readonly<Row>): ToolCallingAgentOptions['modelOptions'] {
  const metadata: Row = { ...(extra ?? {}) };
  let tokens = maxTokens;
  if (thinking && thinking.mode !== 'off') {
    metadata['thinking'] = thinking.mode === 'adaptive'
      ? { type: 'adaptive', ...(thinking.display ? { display: thinking.display } : {}) }
      : { type: 'enabled', budget_tokens: thinking.budgetTokens, ...(thinking.display ? { display: thinking.display } : {}) };
    if (thinking.effort) metadata['reasoningEffort'] = thinking.effort;
    const floor = thinking.mode === 'budget' ? thinking.budgetTokens + 4096 : 16000;
    tokens = Math.max(tokens ?? 0, floor);
  }
  const hasMeta = Object.keys(metadata).length > 0;
  if (!hasMeta && tokens === undefined) return undefined;
  return { ...(hasMeta ? { metadata } : {}), ...(tokens !== undefined ? { maxTokens: tokens } : {}) };
}

const ASK_GUIDE = 'When you need a value or a decision only the person can give, or you are not sure what they mean, call ask_person with ONE question (a choice of 2 to 4 when you can) and stop. Never ask for passwords, keys, tokens or codes.';
const WRITE_GUIDE = 'A change (creating, updating, sending) may wait for the person\'s confirmation. When a tool says it is not done and is waiting, stop: never say it is done until you are told it ran.';
const PLAN_GUIDE = 'Before you act, call plan with the short list of steps you will take. When a step fails or you learn something new, call plan again with the revised steps.';

/**
 * Build a skill session. Each `turn` loads the run from the store, applies the person's input, runs the
 * skill's agent and saves the new state with compare-and-set.
 */
export function weaveSkillSession(opts: SkillSessionOptions): SkillSession {
  const { spec, store } = opts;
  const model = spec.profile && spec.adapt !== false ? adaptModelForAgent(spec.model, spec.profile, spec.adapt || {}) : spec.model;
  const planning = spec.planning ?? (spec.profile ? agenticOf(spec.profile).reasoningControl === 'none' : false);
  const directLimit = skillDirectToolLimit(spec);
  const newId = opts.newId ?? randomUUID;
  const now = opts.now ?? Date.now;
  const leaseMs = opts.leaseMs ?? 120_000;
  const ttlMs = spec.confirmation?.ttlMs ?? DEFAULT_CONFIRM_TTL_MS;
  const iso = (): string => new Date(now()).toISOString();
  const failed = (code: SkillTurnFailure, text: string, runId?: string): SkillTurnOutcome => ({ kind: 'failed', code, text, ...(runId ? { runId } : {}) });

  /** Save with CAS; returns the saved run or undefined when someone else moved it. */
  async function put(run: SkillRun, patch: Partial<SkillRun>): Promise<SkillRun | undefined> {
    const next: SkillRun = { ...run, ...patch, version: run.version + 1, updatedAt: iso() };
    return (await store.save(next, run.version)) ? next : undefined;
  }

  async function load(input: SkillTurnInput): Promise<SkillRun | SkillTurnOutcome> {
    if (input.kind === 'message' && input.runId === undefined) {
      const t = iso();
      const run: SkillRun = { id: newId(), owner: input.owner, skill: spec.name, status: 'working', messages: [], seen: [], version: 0, createdAt: t, updatedAt: t };
      if (!(await store.create(run))) return failed('conflict', 'Could not start the conversation. Try again.');
      return run;
    }
    const run = input.runId === undefined ? undefined : await store.get(input.runId);
    // Another person's run is indistinguishable from a missing one.
    if (!run || run.owner !== input.owner) return failed('not_found', 'That conversation was not found.');
    if (run.status === 'completed' || run.status === 'failed' || run.status === 'canceled') return failed('closed', 'That conversation has ended. Start a new one.', run.id);
    if (run.leaseUntil !== undefined && run.leaseUntil > now()) return failed('busy', 'Still working on the previous message.', run.id);
    return run;
  }

  /** What to tell the model for this input, and whether a confirmed call must run first. */
  function apply(run: SkillRun, input: SkillTurnInput):
    | { readonly ok: true; readonly say?: string; readonly runCall?: PendingToolCall; readonly seen?: readonly SeenValue[] }
    | { readonly ok: false; readonly outcome: SkillTurnOutcome } {
    const p = run.pending;
    if (input.kind === 'message') {
      const words = input.text.trim();
      if (!p) return { ok: true, say: words };
      if (p.kind === 'question') {
        // Typed instead of tapped: the words are the answer.
        return { ok: true, say: answerToText(p.question, { kind: 'text', text: words }), seen: [{ value: words, source: 'person', via: p.question.id }] };
      }
      // Words are never a yes: a message while a write waits asks for a change.
      return { ok: true, say: changeText(p.call, words) };
    }
    if (!p || p.id !== input.pendingId || p.digest !== input.digest) {
      return { ok: false, outcome: failed('stale', 'That is no longer waiting for an answer.', run.id) };
    }
    if (input.kind === 'answer') {
      if (p.kind !== 'question') return { ok: false, outcome: failed('stale', 'That is no longer waiting for an answer.', run.id) };
      if (!answerFits(p.question, input.answer)) return { ok: false, outcome: failed('invalid_answer', 'That answer does not fit the question.', run.id) };
      const a = input.answer;
      const seen: SeenValue[] = a.kind === 'text' ? [{ value: a.text.trim(), source: 'person', via: p.question.id }]
        : a.kind === 'option' ? [{ value: a.optionId, source: 'person', via: p.question.id }] : [];
      return { ok: true, say: answerToText(p.question, a), seen };
    }
    if (p.kind !== 'confirm') return { ok: false, outcome: failed('stale', 'That is no longer waiting for a confirmation.', run.id) };
    const d = confirmDecision(p.call, { pendingId: input.pendingId, digest: input.digest, owner: input.owner, choice: input.choice, ...(input.note !== undefined ? { note: input.note } : {}) }, now());
    switch (d.kind) {
      case 'run': return { ok: true, runCall: p.call };
      case 'change': return { ok: true, say: changeText(p.call, d.note) };
      case 'declined': return { ok: true, say: declinedText(p.call) };
      case 'expired': return { ok: true, say: expiredText(p.call) };
      case 'mismatch': return { ok: false, outcome: failed('stale', 'That confirmation does not match what is waiting.', run.id) };
    }
  }

  /** The skill's tools as the agent sees them: live, each wrapped to hold writes and record seen values. */
  function sessionRegistry(seenSink: SeenValue[], planSink: { plan?: readonly string[] }): ToolRegistry {
    const base = spec.tools && spec.deferTools && directLimit !== undefined ? spec.deferTools(spec.tools, directLimit) : spec.tools;
    const wrapped = new WeakMap<Tool, Tool>();
    const before = spec.confirmation?.before ?? ((c: SkillToolCall) => c.tool.schema.requiresApproval === true);
    const after = spec.confirmation?.after;
    const wrap = (tool: Tool): Tool => {
      let w = wrapped.get(tool);
      if (w) return w;
      w = {
        schema: tool.schema,
        async invoke(ctx: ExecutionContext, input: ToolInput): Promise<ToolOutput> {
          const call = { tool, args: input.arguments };
          if (before(call)) throw new EndTurnSignal(heldForConfirmationText(tool.schema.name), { kind: 'confirm', tool: tool.schema.name, args: input.arguments });
          const output = await tool.invoke(ctx, input);
          if (after?.({ ...call, output })) throw new EndTurnSignal(heldForConfirmationText(tool.schema.name), { kind: 'confirm', tool: tool.schema.name, args: input.arguments });
          if (spec.seen && !output.isError) seenSink.push(...spec.seen({ ...call, output }));
          return output;
        },
      };
      wrapped.set(tool, w);
      return w;
    };
    const own: Tool[] = [createAskPersonTool({ newId })];
    if (spec.handoffTargets !== undefined) {
      const t = spec.handoffTargets;
      own.push(createHandoffTool({ allowed: typeof t === 'function' ? t : () => t }));
    }
    if (planning) {
      own.push(weaveTool<{ steps?: unknown }>({
        name: 'plan',
        description: 'Write or revise your plan: the short ordered list of steps you will take. It is kept across turns.',
        parameters: { type: 'object', properties: { steps: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 12 } }, required: ['steps'] },
        riskLevel: 'read-only',
        execute: async (args) => {
          const steps = Array.isArray(args.steps) ? args.steps.filter((s): s is string => typeof s === 'string' && s.trim() !== '').map((s) => s.trim().slice(0, 200)) : [];
          if (steps.length === 0) return { content: 'A plan needs at least one step.', isError: true };
          planSink.plan = steps.slice(0, 12);
          return `Plan noted (${steps.length} steps). Carry on with the first step not yet done.`;
        },
      }));
    }
    const ownByName = new Map(own.map((t) => [t.schema.name, t] as const));
    const list = (): Tool[] => [...(base?.list() ?? []).filter((t) => !ownByName.has(t.schema.name)).map(wrap), ...own];
    return {
      register: (t) => { if (!base) throw new Error('the skill has no tool registry'); base.register(t); },
      unregister: (n) => base?.unregister(n),
      get: (n) => ownByName.get(n) ?? (base?.get(n) ? wrap(base.get(n)!) : undefined),
      list,
      listByTag: (tag) => list().filter((t) => t.schema.tags?.includes(tag)),
      toDefinitions: () => list().map((t) => ({ name: t.schema.name, description: t.schema.description, parameters: t.schema.parameters })),
    };
  }

  function systemPrompt(plan: readonly string[] | undefined): string {
    const parts = [spec.instructions.trim(), ASK_GUIDE, WRITE_GUIDE];
    if (planning) parts.push(PLAN_GUIDE);
    if (plan && plan.length > 0) parts.push(`Your plan so far:\n${plan.map((s, i) => `${i + 1}. ${s}`).join('\n')}`);
    return parts.filter((p) => p !== '').join('\n\n');
  }

  async function runAgent(ctx: ExecutionContext, run: SkillRun): Promise<SkillTurnOutcome> {
    const seen: SeenValue[] = [];
    const planSink: { plan?: readonly string[] } = {};
    const agent = weaveAgent({
      ...spec.agentOptions,
      name: spec.name,
      model,
      tools: sessionRegistry(seen, planSink),
      systemPrompt: systemPrompt(run.plan),
      maxSteps: spec.maxSteps ?? 12,
      ...(spec.reflect ? { reflect: spec.reflect } : {}),
      ...(spec.verify ? { verify: spec.verify } : {}),
      ...(spec.contextManagement ? { contextManagement: spec.contextManagement } : {}),
      ...(() => { const m = skillModelOptions(spec.thinking, spec.maxTokens, spec.modelMetadata); return m ? { modelOptions: m } : {}; })(),
    });

    let result;
    try {
      result = await agent.run(ctx, { messages: run.messages, goal: spec.name });
    } catch (err) {
      await put(run, { leaseUntil: undefined });
      return failed('error', `Something went wrong: ${err instanceof Error ? err.message : String(err)}`, run.id);
    }

    // Keep the conversation without the system prompt(s) at the top.
    const all = result.messages;
    let start = 0;
    while (start < all.length && all[start]!.role === 'system') start++;
    const messages = all.slice(start);
    const base: Partial<SkillRun> = {
      messages, seen: [...run.seen, ...seen], leaseUntil: undefined,
      ...(planSink.plan ? { plan: planSink.plan } : {}),
    };

    const end = endTurnOf<AskPayload | HandoffPayload | { kind: 'confirm'; tool: string; args: Row }>(result);
    let outcome: SkillTurnOutcome;
    let patch: Partial<SkillRun>;
    const said = lastAssistantText(messages);
    if (result.status === 'needs_approval' && end) {
      const p = end.payload;
      if (p.kind === 'question') {
        const digest = digestToolCall('ask_person', JSON.parse(canonicalJson(p.question)) as Row);
        patch = { ...base, status: 'input_required', pending: { kind: 'question', id: p.question.id, digest, question: p.question } };
        outcome = { kind: 'question', runId: run.id, text: p.question.prompt, question: p.question, pendingId: p.question.id, digest };
      } else if (p.kind === 'handoff') {
        patch = { ...base, status: 'completed', pending: undefined, handoff: { target: p.target, reason: p.reason } };
        outcome = { kind: 'completed', runId: run.id, text: said || `Handing this to ${p.target}.`, handoff: { target: p.target, reason: p.reason } };
      } else {
        const description = spec.tools?.get(p.tool)?.schema.description;
        const call = createPendingToolCall({ tool: p.tool, args: p.args, owner: run.owner, now: now(), ttlMs, newId, ...(description !== undefined ? { description } : {}) });
        patch = { ...base, status: 'confirm_required', pending: { kind: 'confirm', id: call.id, digest: call.digest, call } };
        outcome = { kind: 'confirm', runId: run.id, text: said || call.title, pending: call };
      }
    } else if (result.status === 'completed') {
      patch = { ...base, status: spec.completeOnAnswer ? 'completed' : 'working', pending: undefined };
      outcome = spec.completeOnAnswer ? { kind: 'completed', runId: run.id, text: result.output } : { kind: 'answer', runId: run.id, text: result.output };
    } else if (result.status === 'guardrail_denied') {
      patch = { ...base, status: 'working', pending: undefined };
      outcome = failed('guardrail_denied', 'That answer was withheld by policy.', run.id);
    } else {
      patch = { ...base, status: 'failed', pending: undefined };
      outcome = failed('max_steps', 'The skill could not finish this in the steps it has.', run.id);
    }
    const saved = await put(run, patch);
    return saved ? outcome : failed('conflict', 'The conversation changed while this was running. Try again.', run.id);
  }

  return {
    async turn(ctx, input) {
      const loaded = await load(input);
      if ('kind' in loaded) return loaded;
      let run = loaded;
      const applied = apply(run, input);
      if (!applied.ok) return applied.outcome;

      // Claim the run and consume the pending item in ONE compare-and-set.
      const claim: Partial<SkillRun> = {
        status: 'working', pending: undefined, leaseUntil: now() + leaseMs,
        ...(applied.say !== undefined ? { messages: [...run.messages, { role: 'user', content: applied.say }] } : {}),
        ...(applied.seen && applied.seen.length > 0 ? { seen: [...run.seen, ...applied.seen] } : {}),
      };
      const claimed = await put(run, claim);
      if (!claimed) return failed('conflict', 'That was already answered.', run.id);
      run = claimed;

      if (applied.runCall) {
        const tool = spec.tools?.get(applied.runCall.tool);
        const outcome = tool
          ? await runConfirmedToolCall(applied.runCall, {
              ctx, tool, newId,
              ...(spec.confirmation?.wrap ? { confirm: spec.confirmation.wrap } : {}),
              ...(spec.confirmation?.after ? { isHeld: (output: ToolOutput) => spec.confirmation!.after!({ tool, args: applied.runCall!.args, output }) } : {}),
            })
          : { kind: 'refused' as const, text: `Refused: ${applied.runCall.title} was NOT done (the tool is not available). Tell the person it did not happen; do not say it is done.` };
        // Record that it ran BEFORE asking the model anything, so it can never run again.
        const recorded = await put(run, { messages: [...run.messages, { role: 'user', content: outcome.text }] });
        if (!recorded) return failed('conflict', 'The conversation changed while this was running.', run.id);
        run = recorded;
      }
      return runAgent(ctx, run);
    },
  };
}

function lastAssistantText(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'assistant' && typeof m.content === 'string' && m.content.trim() !== '') return m.content.trim();
    if (m.role === 'user') return '';
  }
  return '';
}
