// SPDX-License-Identifier: MIT
/**
 * The definition register's vocabulary: agents and skills as tenant-scoped rows with versions.
 *
 * A *definition* is one agent or one skill a workspace owns, found by `(tenantId, kind, key)`. Its content lives in
 * numbered *versions*. A version is a draft while someone (a person, or an assistant on a person's behalf) is writing it,
 * then live once published. Publishing a newer version retires the old live one, and rolling back brings an older
 * version back. Every version keeps who wrote it, who approved it, what changed from the version it was based on,
 * and a content hash, so a run can say exactly which definition produced it.
 *
 * Everything here is plain data. No function, class or model object is stored, so the same rows can sit in any
 * database, be exported as JSON, and be written by a form, an import or a model's tool call.
 */

/** The two kinds of definition the register holds. */
export const DEFINITION_KINDS = ['agent', 'skill'] as const;
export type DefinitionKind = (typeof DEFINITION_KINDS)[number];

/**
 * Where a definition stands as a whole.
 * - `draft`: it has never been published.
 * - `live`: it has a live version that runs.
 * - `paused`: it has a live version, but takes no new work (an agent's intake is stopped).
 * - `retired`: nothing of it runs. Rolling back to one of its versions brings it back.
 */
export const DEFINITION_STATUSES = ['draft', 'live', 'paused', 'retired'] as const;
export type DefinitionStatus = (typeof DEFINITION_STATUSES)[number];

/**
 * Where one version stands.
 * - `draft`: being written; it can be changed in place.
 * - `review`: submitted for review; changing it again turns it back into a draft.
 * - `live`: the version that runs (at most one per definition).
 * - `retired`: it was live and a newer version replaced it, or the definition was retired.
 * - `rolled_back`: it was live and a roll back replaced it.
 * - `discarded`: a draft someone threw away. Kept, so history never has holes.
 */
export const VERSION_STATES = ['draft', 'review', 'live', 'retired', 'rolled_back', 'discarded'] as const;
export type VersionState = (typeof VERSION_STATES)[number];

/** Who wrote a version: a person by hand, an assistant (a model working for a person), a pack, or an import. */
export const DEFINITION_SOURCES = ['person', 'assistant', 'pack', 'import'] as const;
export type DefinitionSource = (typeof DEFINITION_SOURCES)[number];

/** The person or service acting. `id` is the accountable person; `via` says how they acted. */
export interface DefinitionActor {
  readonly id: string;
  /** Default `person`. A model writing for a person is `assistant`. */
  readonly via?: DefinitionSource;
}

// ---------------------------------------------------------------------------------------------------------------
// Prompt bindings
// ---------------------------------------------------------------------------------------------------------------

/** Where a bound prompt variable takes its value from. */
export type PromptBindingValue =
  /** A field of the input the agent or skill is given, by dotted path (`short_description`, `caller.name`). */
  | { readonly from: 'input'; readonly path: string }
  /** A value the host puts in the run context (`tenant_name`, `user_name`, `today`). */
  | { readonly from: 'context'; readonly key: string }
  /** A fixed value written on the definition. */
  | { readonly value: string | number | boolean };

/**
 * A link from a skill or agent to a prompt in the prompt library (Prompt Studio). The prompt is found by key;
 * `version` pins one version, and leaving it out follows whichever version the prompt library has live.
 */
export interface PromptBinding {
  /** The prompt's key. */
  readonly prompt: string;
  /** A pinned prompt version (`'3'`, `'1.2'`). Omit to follow the prompt's live version. */
  readonly version?: string;
  /** How each prompt variable is filled. */
  readonly variables?: Readonly<Record<string, PromptBindingValue>>;
}

// ---------------------------------------------------------------------------------------------------------------
// Skill content
// ---------------------------------------------------------------------------------------------------------------

/** The kinds of decision a skill makes (one reusable decision each). */
export const SKILL_KINDS = ['classifier', 'recommender', 'generator', 'summariser', 'scorer', 'retriever', 'extractor', 'detector'] as const;
export type SkillKind = (typeof SKILL_KINDS)[number];

/** The value types a skill output can have. */
export const SKILL_OUTPUT_TYPES = ['string', 'number', 'integer', 'boolean', 'choice', 'list'] as const;
export type SkillOutputType = (typeof SKILL_OUTPUT_TYPES)[number];

/** One value a skill returns, for example the `category` of an incident. */
export interface SkillOutput {
  /** The field the value is for (usually a field of `table`). */
  readonly field: string;
  /** Default `string`. */
  readonly type?: SkillOutputType;
  /** For `choice`: the allowed values. */
  readonly choices?: readonly string[];
  /** The value is written only at or above this confidence (0 to 1); below it the field is left blank with a reason. */
  readonly minConfidence?: number;
  /** Switched off outputs stay in the definition but are not asked for. Default on. */
  readonly enabled?: boolean;
  /** What the value means, for the model. */
  readonly description?: string;
}

/** What happens when the model's answer does not match the output contract. */
export const VIOLATION_ACTIONS = ['retry_then_person', 'person', 'leave_blank'] as const;
export type ViolationAction = (typeof VIOLATION_ACTIONS)[number];

/** How a model is chosen: a routing policy, never a raw model id. */
export const ROUTING_POLICIES = ['balanced', 'quality', 'cost', 'local-first'] as const;
export type RoutingPolicy = (typeof ROUTING_POLICIES)[number];

/** Model settings a definition may carry. */
export interface DefinitionModelSettings {
  readonly routing?: RoutingPolicy;
  /** A model tier from the host's allowed list (`fast`, `balanced`, `deep`), never a model id. */
  readonly tier?: string;
  readonly temperature?: number;
  readonly maxTokens?: number;
  readonly outputMode?: 'json' | 'text';
}

/** A few-shot example: an input and the answer expected for it. */
export interface SkillDefinitionExample {
  readonly input: string | Readonly<Record<string, unknown>>;
  readonly expected: string | Readonly<Record<string, unknown>>;
  /** The record the example was taken from, when it came from one. */
  readonly sourceRecord?: string;
  readonly notes?: string;
}

/** A test case: an input and the outputs it must produce. */
export interface SkillDefinitionTest {
  /** A short id, unique in the skill (`T-001`). */
  readonly key: string;
  readonly input: string | Readonly<Record<string, unknown>>;
  readonly expected: Readonly<Record<string, unknown>>;
}

/** A JSON-schema object (kept loose: it is data). */
export type JsonSchemaObject = Readonly<Record<string, unknown>>;

/** A skill: one reusable decision with inputs, outputs and a contract. */
export interface SkillSpec {
  readonly name: string;
  /** Model-facing: what the skill decides and when it applies. */
  readonly description: string;
  readonly kind: SkillKind;
  /** The table whose records the skill reads (its inputs and outputs are fields of it). */
  readonly table?: string;
  /** The input fields, as dotted paths. */
  readonly inputs?: readonly string[];
  readonly outputs?: readonly SkillOutput[];
  /** The output contract. Leave it out and the register generates one from `outputs`. */
  readonly outputContract?: JsonSchemaObject;
  /** How to decide, in words. */
  readonly instructions?: string;
  /** A linked prompt from the prompt library. */
  readonly prompt?: PromptBinding;
  /** Tool names the skill may use. Skills are read-only: the calling agent writes. */
  readonly tools?: readonly string[];
  readonly model?: DefinitionModelSettings;
  /** Default `retry_then_person`. */
  readonly onViolation?: ViolationAction;
  readonly examples?: readonly SkillDefinitionExample[];
  readonly tests?: readonly SkillDefinitionTest[];
  readonly whenToUse?: string;
  readonly whenNotToUse?: string;
  readonly tags?: readonly string[];
}

// ---------------------------------------------------------------------------------------------------------------
// Agent content
// ---------------------------------------------------------------------------------------------------------------

export const AGENT_MODES = ['supervisor', 'worker', 'background'] as const;
export type AgentMode = (typeof AGENT_MODES)[number];

/** How far an agent may go on its own for one action. */
export const AUTONOMY_LEVELS = ['suggest', 'with_approval', 'alone'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

/** What an agent may do with one tool. */
export const TOOL_PERMISSIONS = ['read', 'propose', 'act'] as const;
export type ToolPermission = (typeof TOOL_PERMISSIONS)[number];

/** One skill an agent uses, in order. */
export interface AgentSkillRef {
  readonly skill: string;
  /** Lower runs first. Defaults to the position in the list. */
  readonly order?: number;
  /** A pinned skill version. Omit to use the skill's live version. */
  readonly versionPin?: number;
  /** Default on. */
  readonly enabled?: boolean;
}

/** One tool an agent may use. */
export interface AgentToolRef {
  readonly tool: string;
  readonly permission: ToolPermission;
  /** A narrower scope, as the host's tool catalogue understands it. */
  readonly scope?: string;
}

/** An agent: who it is, what it uses, and how far it may go alone. */
export interface AgentSpec {
  readonly name: string;
  /** Model-facing: what the agent is for. Also how a supervisor decides to delegate to it. */
  readonly description: string;
  readonly mode: AgentMode;
  /** The agent's own instructions (its system prompt when no prompt is linked). */
  readonly instructions?: string;
  /** A linked prompt from the prompt library. */
  readonly prompt?: PromptBinding;
  readonly skills?: readonly AgentSkillRef[];
  readonly tools?: readonly AgentToolRef[];
  /** Agents (by key) a supervisor may delegate to. */
  readonly workers?: readonly string[];
  /** What starts the agent (keys from the host's trigger catalogue). */
  readonly triggers?: readonly string[];
  /** Where it answers (`chat`, `teams`, `email`). */
  readonly channels?: readonly string[];
  readonly model?: DefinitionModelSettings;
  readonly autonomy?: {
    /** For any action not listed. Default `suggest`. */
    readonly default?: AutonomyLevel;
    readonly actions?: Readonly<Record<string, AutonomyLevel>>;
    /** Below this confidence everything goes to a person. */
    readonly minConfidence?: number;
  };
  readonly budget?: {
    readonly monthly?: number;
    readonly perRun?: number;
    readonly currency?: string;
    readonly maxSteps?: number;
  };
  /** Guardrails by key, each on or off with an optional threshold. */
  readonly guardrails?: Readonly<Record<string, { readonly enabled: boolean; readonly threshold?: number }>>;
  /** Memory kinds the agent keeps. */
  readonly memory?: readonly string[];
  /** The service identity the agent runs as. */
  readonly runAs?: string;
  readonly tags?: readonly string[];
}

/** The content of a definition, by kind. */
export type DefinitionSpec<K extends DefinitionKind = DefinitionKind> = K extends 'agent' ? AgentSpec : SkillSpec;

// ---------------------------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------------------------

/** One field-level difference between two versions. `path` is a JSON pointer (`/outputs/0/minConfidence`). */
export interface DefinitionDiffEntry {
  readonly path: string;
  readonly op: 'add' | 'remove' | 'change';
  readonly before?: unknown;
  readonly after?: unknown;
}

/** The definition row: one agent or skill a tenant owns. */
export interface DefinitionRecord {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: DefinitionKind;
  readonly key: string;
  /** Copied from the latest version, so a list needs no version read. */
  readonly name: string;
  readonly description: string;
  readonly status: DefinitionStatus;
  /** The live version number, or null. */
  readonly liveVersion: number | null;
  /** The open draft (or version in review), or null. */
  readonly draftVersion: number | null;
  /** The highest version number used so far. */
  readonly latestVersion: number;
  readonly owner: string | null;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Bumped on every write. A write that names an older revision is refused (two people editing at once). */
  readonly revision: number;
}

/** One version of a definition. */
export interface DefinitionVersion<S = AgentSpec | SkillSpec> {
  readonly id: string;
  readonly definitionId: string;
  readonly tenantId: string;
  readonly kind: DefinitionKind;
  readonly key: string;
  /** 1-based, one higher than any version before it. */
  readonly version: number;
  readonly state: VersionState;
  readonly spec: S;
  /** SHA-256 of the spec's canonical JSON. */
  readonly contentHash: string;
  /** The version this one was started from, or null for the first. */
  readonly basedOn: number | null;
  /** The accountable person who last saved it. */
  readonly author: string;
  /** Everyone who saved it. None of them can approve it. */
  readonly editors: readonly string[];
  readonly source: DefinitionSource;
  /** The difference from `basedOn`. */
  readonly diff: readonly DefinitionDiffEntry[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly submittedAt: string | null;
  readonly publishedAt: string | null;
  readonly publishedBy: string | null;
  /** The people who approved it, as the host's approvals recorded them. */
  readonly approvedBy: readonly string[];
  readonly note: string | null;
}

// ---------------------------------------------------------------------------------------------------------------
// Policy, problems, events
// ---------------------------------------------------------------------------------------------------------------

/** The changes that can need approval. */
export const GOVERNED_CHANGES = ['publish', 'rollback', 'retire', 'remove'] as const;
export type GovernedChange = (typeof GOVERNED_CHANGES)[number];

/**
 * How many approvals each change needs, and whether publishing needs a submitted review first. This is
 * configuration: a host reads it from its own settings rows, per tenant and kind.
 *
 * The person who made the change never counts as an approver of it. For `publish` the change is the version's
 * content, so its author cannot approve it (and the publisher counts as an approver when they are not the author).
 * For `rollback`, `retire` and `remove` the change is the request, so the person asking cannot approve it.
 */
export interface DefinitionPolicy {
  readonly approvals?: Partial<Readonly<Record<GovernedChange, number>>>;
  /** Publish only a version that was submitted for review. Default false. */
  readonly requireReview?: boolean;
}

/** The default policy: nothing needs approval except removing a definition for good, which needs two people. */
export const DEFAULT_DEFINITION_POLICY: Required<Pick<DefinitionPolicy, 'requireReview'>> & {
  readonly approvals: Readonly<Record<GovernedChange, number>>;
} = Object.freeze({
  approvals: Object.freeze({ publish: 0, rollback: 0, retire: 0, remove: 2 }),
  requireReview: false,
});

/**
 * One problem with a definition. `blocks` says what it stops: `save` (the spec is malformed and cannot be stored),
 * `publish` (it can be saved as a draft but not published yet), or nothing (`warning`, shown only).
 */
export interface DefinitionProblem {
  readonly path: string;
  readonly message: string;
  readonly blocks: 'save' | 'publish' | 'warning';
}

/** Something that happened in the register, for the host's audit trail and notifications. */
export interface DefinitionEvent {
  readonly type:
    | 'definition.created'
    | 'definition.duplicated'
    | 'draft.saved'
    | 'draft.discarded'
    | 'version.submitted'
    | 'version.published'
    | 'version.rolled_back'
    | 'definition.paused'
    | 'definition.resumed'
    | 'definition.retired'
    | 'definition.removed';
  readonly tenantId: string;
  readonly kind: DefinitionKind;
  readonly key: string;
  readonly version?: number;
  readonly actor: DefinitionActor;
  readonly approvedBy?: readonly string[];
  readonly at: string;
}

/** Why the register refused. `code` is stable; `message` is a plain sentence safe to show. */
export class DefinitionError extends Error {
  constructor(
    readonly code:
      | 'not_found'
      | 'exists'
      | 'invalid'
      | 'not_ready'
      | 'conflict'
      | 'needs_approval'
      | 'needs_review'
      | 'no_draft'
      | 'bad_state'
      | 'no_tenant',
    message: string,
    readonly problems: readonly DefinitionProblem[] = [],
  ) {
    super(message);
    this.name = 'DefinitionError';
  }
}
