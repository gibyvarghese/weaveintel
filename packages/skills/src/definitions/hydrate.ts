// SPDX-License-Identifier: MIT
/**
 * From rows to something that runs: a published skill becomes a `SkillDefinition` (the shape the rest of this
 * package activates, matches and renders), and a published agent becomes an `AgentPlan`, everything a host needs to
 * build the agent with `@weaveintel/agents` (`weaveAgent({ systemPrompt, workers, tools… })`) or a live agent.
 *
 * The plan resolves every reference for one tenant at one moment: the agent's prompt binding, its skills in order at
 * their pinned (or live) versions, its workers (recursively, with a depth limit), and it lists every definition
 * version it used, so a run can record exactly what produced it.
 */
import type { SkillCategory, SkillDefinition } from '../types.js';
import { resolvePromptBinding, type PromptSource } from './prompt-binding.js';
import type { DefinitionRegister, ResolvedDefinition } from './register.js';
import type {
  AgentMode,
  AgentSpec,
  AgentToolRef,
  AutonomyLevel,
  DefinitionKind,
  DefinitionModelSettings,
  SkillKind,
  SkillSpec,
} from './types.js';
import { canonicalJson } from './util.js';
import { outputContractOf } from './validate.js';

const CATEGORY_OF: Readonly<Record<SkillKind, SkillCategory>> = {
  classifier: 'analysis',
  scorer: 'analysis',
  detector: 'compliance',
  extractor: 'extraction',
  generator: 'synthesis',
  summariser: 'synthesis',
  recommender: 'planning',
  retriever: 'research',
};

const asText = (v: unknown): string => (typeof v === 'string' ? v : canonicalJson(v));

/**
 * A published skill as a `SkillDefinition`. `instructions` is the rendered linked prompt when one is given, else the
 * skill's own instructions.
 */
export function toSkillDefinition(resolved: Pick<ResolvedDefinition<'skill'>, 'definition' | 'version' | 'spec'>, opts: { readonly instructions?: string } = {}): SkillDefinition {
  const spec: SkillSpec = resolved.spec;
  const contract = outputContractOf(spec);
  const outputs = (spec.outputs ?? []).filter((o) => o.enabled !== false);
  const thresholds = outputs.filter((o) => o.minConfidence !== undefined).map((o) => `${o.field} at ${o.minConfidence}`);
  const instructions = opts.instructions ?? spec.instructions;
  return {
    id: resolved.definition.key,
    name: spec.name,
    version: String(resolved.version.version),
    enabled: resolved.definition.status === 'live',
    category: CATEGORY_OF[spec.kind] ?? 'general',
    summary: spec.description,
    description: spec.description,
    ...(spec.whenToUse ? { whenToUse: spec.whenToUse } : {}),
    ...(spec.whenNotToUse ? { whenNotToUse: spec.whenNotToUse } : {}),
    ...(instructions ? { instructions } : {}),
    ...(spec.inputs && spec.inputs.length > 0 ? { requiredContext: `Fields: ${spec.inputs.join(', ')}${spec.table ? ` of ${spec.table}` : ''}.` } : {}),
    outputGuidance:
      outputs.length > 0
        ? `Return ${outputs.map((o) => o.field).join(', ')}, each with a value, a confidence from 0 to 1 and a reason.${thresholds.length > 0 ? ` Leave a value blank (null) below its threshold: ${thresholds.join(', ')}.` : ''}`
        : 'Return an answer that matches the output contract.',
    outputContract: { narrative: 'The answer must match this JSON schema.', schemaJson: JSON.stringify(contract) },
    ...(spec.examples && spec.examples.length > 0
      ? { examples: spec.examples.map((e) => ({ input: asText(e.input), output: asText(e.expected), ...(e.notes ? { notes: e.notes } : {}) })) }
      : {}),
    policy: { sideEffectsAllowed: false, ...(spec.tools ? { allowedTools: [...spec.tools] } : {}), tenantBoundary: 'tenant' },
    ...(spec.tools && spec.tools.length > 0 ? { toolNames: [...spec.tools] } : {}),
    ...(spec.tags ? { tags: [...spec.tags] } : {}),
    ...(spec.model?.tier ? { modelTier: spec.model.tier } : {}),
    lifecycle: 'active',
  };
}

/** One definition version a plan used. */
export interface PlanProvenance {
  readonly kind: DefinitionKind;
  readonly key: string;
  readonly version: number;
  readonly contentHash: string;
  readonly ownerTenantId: string;
}

/** Everything a host needs to build and run one agent. */
export interface AgentPlan {
  readonly key: string;
  readonly version: number;
  readonly name: string;
  /** Model-facing purpose; a supervisor delegates by it. */
  readonly description: string;
  readonly mode: AgentMode;
  /** The system prompt: the rendered linked prompt, else the agent's instructions. */
  readonly systemPrompt: string;
  /** The prompt used, when one is linked. */
  readonly prompt?: { readonly key: string; readonly version: string; readonly selectedBy: string };
  /** Enabled skills in order, at the versions the agent pinned (or their live ones). */
  readonly skills: ReadonlyArray<{ readonly key: string; readonly version: number; readonly definition: SkillDefinition }>;
  readonly tools: readonly AgentToolRef[];
  readonly workers: readonly AgentPlan[];
  readonly model: DefinitionModelSettings;
  readonly autonomy: { readonly default: AutonomyLevel; readonly actions: Readonly<Record<string, AutonomyLevel>>; readonly minConfidence?: number };
  readonly budget: NonNullable<AgentSpec['budget']>;
  readonly guardrails: NonNullable<AgentSpec['guardrails']>;
  readonly memory: readonly string[];
  readonly triggers: readonly string[];
  readonly channels: readonly string[];
  readonly runAs?: string;
  /** Every definition version this plan used, the agent's first. */
  readonly provenance: readonly PlanProvenance[];
}

export type AgentPlanResult =
  | { readonly ok: true; readonly plan: AgentPlan }
  | { readonly ok: false; readonly code: 'NOT_LIVE' | 'SKILL_NOT_LIVE' | 'WORKER_NOT_LIVE' | 'LOOP' | 'TOO_DEEP' | 'PROMPT'; readonly message: string };

export interface PlanAgentOptions {
  readonly prompts?: PromptSource;
  /** Values for `context` prompt variables. */
  readonly context?: Readonly<Record<string, unknown>>;
  /** The input the run starts with, for `input` prompt variables. */
  readonly input?: unknown;
  /** How deep supervisor → worker nesting may go. Default 3. */
  readonly maxDepth?: number;
}

/** Build the plan for one agent, for one tenant, from published definitions only. */
export async function planAgent(register: DefinitionRegister, input: { readonly tenantId: string; readonly key: string; readonly version?: number }, opts: PlanAgentOptions = {}): Promise<AgentPlanResult> {
  const maxDepth = opts.maxDepth ?? 3;

  async function systemPromptOf(spec: AgentSpec | SkillSpec, what: string): Promise<{ ok: true; text: string; prompt?: { key: string; version: string; selectedBy: string } } | { ok: false; message: string }> {
    if (spec.prompt && opts.prompts) {
      const r = await resolvePromptBinding(spec.prompt, opts.prompts, {
        tenantId: input.tenantId,
        ...(opts.input !== undefined ? { input: opts.input } : {}),
        ...(opts.context ? { context: opts.context } : {}),
      });
      if (!r.ok) return { ok: false, message: `${what}: ${r.message}` };
      return { ok: true, text: r.text, prompt: { key: r.prompt, version: r.version, selectedBy: r.selectedBy } };
    }
    return { ok: true, text: spec.instructions ?? '' };
  }

  async function build(key: string, version: number | undefined, depth: number, path: readonly string[]): Promise<AgentPlanResult> {
    if (path.includes(key)) return { ok: false, code: 'LOOP', message: `Agent ${key} delegates back to itself (${[...path, key].join(' → ')}).` };
    if (depth > maxDepth) return { ok: false, code: 'TOO_DEEP', message: `Delegation from ${path[0]} goes deeper than ${maxDepth} levels.` };
    const agent = await register.resolve({ tenantId: input.tenantId, kind: 'agent', key, ...(version !== undefined ? { version } : {}) });
    if (!agent) return { ok: false, code: path.length === 0 ? 'NOT_LIVE' : 'WORKER_NOT_LIVE', message: `Agent ${key} is not live.` };
    const spec = agent.spec;
    const provenance: PlanProvenance[] = [{ kind: 'agent', key, version: agent.version.version, contentHash: agent.version.contentHash, ownerTenantId: agent.ownerTenantId }];

    const sp = await systemPromptOf(spec, `Agent ${key}`);
    if (!sp.ok) return { ok: false, code: 'PROMPT', message: sp.message };

    const refs = (spec.skills ?? []).map((s, i) => ({ ...s, order: s.order ?? i })).filter((s) => s.enabled !== false).sort((a, b) => a.order - b.order);
    const skills: Array<{ key: string; version: number; definition: SkillDefinition }> = [];
    for (const ref of refs) {
      const skill = await register.resolve({ tenantId: input.tenantId, kind: 'skill', key: ref.skill, ...(ref.versionPin !== undefined ? { version: ref.versionPin } : {}) });
      if (!skill) {
        return { ok: false, code: 'SKILL_NOT_LIVE', message: ref.versionPin !== undefined ? `Skill ${ref.skill} has no published version ${ref.versionPin}.` : `Skill ${ref.skill} is not live.` };
      }
      const ssp = await systemPromptOf(skill.spec, `Skill ${ref.skill}`);
      if (!ssp.ok) return { ok: false, code: 'PROMPT', message: ssp.message };
      skills.push({ key: ref.skill, version: skill.version.version, definition: toSkillDefinition(skill, ssp.text ? { instructions: ssp.text } : {}) });
      provenance.push({ kind: 'skill', key: ref.skill, version: skill.version.version, contentHash: skill.version.contentHash, ownerTenantId: skill.ownerTenantId });
    }

    const workers: AgentPlan[] = [];
    if (spec.mode === 'supervisor') {
      for (const w of spec.workers ?? []) {
        const r = await build(w, undefined, depth + 1, [...path, key]);
        if (!r.ok) return r;
        workers.push(r.plan);
        provenance.push(...r.plan.provenance);
      }
    }

    const plan: AgentPlan = {
      key,
      version: agent.version.version,
      name: spec.name,
      description: spec.description,
      mode: spec.mode,
      systemPrompt: sp.text,
      ...(sp.prompt ? { prompt: sp.prompt } : {}),
      skills,
      tools: [...(spec.tools ?? [])],
      workers,
      model: { ...(spec.model ?? {}) },
      autonomy: {
        default: spec.autonomy?.default ?? 'suggest',
        actions: { ...(spec.autonomy?.actions ?? {}) },
        ...(spec.autonomy?.minConfidence !== undefined ? { minConfidence: spec.autonomy.minConfidence } : {}),
      },
      budget: { ...(spec.budget ?? {}) },
      guardrails: { ...(spec.guardrails ?? {}) },
      memory: [...(spec.memory ?? [])],
      triggers: [...(spec.triggers ?? [])],
      channels: [...(spec.channels ?? [])],
      ...(spec.runAs ? { runAs: spec.runAs } : {}),
      provenance,
    };
    return { ok: true, plan };
  }

  return build(input.key, input.version, 0, []);
}

/** The autonomy level an agent plan allows for one action. */
export function autonomyFor(plan: Pick<AgentPlan, 'autonomy'>, action: string, confidence?: number): AutonomyLevel {
  if (confidence !== undefined && plan.autonomy.minConfidence !== undefined && confidence < plan.autonomy.minConfidence) return 'suggest';
  return plan.autonomy.actions[action] ?? plan.autonomy.default;
}
