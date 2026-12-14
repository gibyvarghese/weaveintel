// SPDX-License-Identifier: MIT
export { weaveAgent, resumeFromCheckpoint, DEFAULT_EMPTY_REPLY_PROMPT, type ToolCallingAgentOptions } from './agent.js';
// P5-1: Checkpoint / resume
export {
  InMemoryCheckpointStore,
  createSQLiteCheckpointStore,
  generateRunId,
  type AgentCheckpoint,
  type CheckpointStore,
  type ResumeOptions,
} from './checkpoint.js';
// P5-2: Dynamic worker registry
export {
  createWorkerRegistry,
  type WorkerRegistry,
} from './worker-registry.js';
// P4-1: Portable memory tool set factory
export {
  createMemoryToolSet,
  createMemoryToolRegistry,
  type MemoryToolSetOptions,
  type SemanticMemoryEntry,
  type EntityMemoryEntry,
  type EpisodeEntry,
  type MemoryProfileResult,
  type MemorySnapshotResult,
} from './memory-tools.js';
// P4-3: Knowledge graph memory tools
export {
  createGraphMemoryToolSet,
  createGraphMemoryToolRegistry,
  type GraphMemoryStore,
} from './memory-graph.js';
export { type ContextManagementOptions, estimateTokens, applyContextManagement } from './context-manager.js';
// P3-1: HITL interrupt
export {
  createHumanTaskInterruptHandler,
  autoApproveInterruptHandler,
  autoRejectInterruptHandler,
  type InterruptHandler,
  type InterruptEvent,
  type InterruptResolution,
  type InterruptType,
  type HumanTaskInterruptHandlerOptions,
} from './interrupt.js';
// P3-2: Agent handoff
export {
  buildHandoffTools,
  HandoffSignal,
  type HandoffDefinition,
  type HandoffMetadata,
} from './handoff.js';
// P3-3: A2A worker factory
export {
  weaveA2AWorker,
  weaveA2AWorkerFromCard,
  type WeaveA2AWorkerOptions,
} from './a2a-worker.js';
export { weaveSupervisor, type SupervisorOptions, type WorkerDefinition } from './supervisor.js';
export {
  buildSupervisorUtilityTools,
  buildDatetimeTool,
  mathEvalTool,
  unitConvertTool,
  type SupervisorUtilityToolsOptions,
} from './supervisor-tools.js';
export { createSelfCritic, createRubricCritic, type SelfCriticOptions, type RubricCriticOptions } from './reflect.js';
export { weaveRubricVerifier } from './verify.js';
export {
  createVoteResolver,
  createJudgeResolver,
  createArbiterResolver,
  weaveEnsemble,
  type EnsembleOptions,
  type EnsembleResult,
  type JudgeResolverOptions,
  type ArbiterResolverOptions,
} from './ensemble.js';
// P6-1: Multi-tier evaluation pipeline
export {
  runEvalPipeline,
  type EvalPipelineOptions,
  type EvalPipelineReport,
  type EvalStageConfig,
  type EvalStageResult,
  type EvalSchemaStage,
  type EvalReflectStage,
  type EvalVerifyStage,
  type EvalEnsembleStage,
  type EvalSchemaStageResult,
  type EvalReflectStageResult,
  type EvalVerifyStageResult,
  type EvalEnsembleStageResult,
  type RunPipelineInput,
  type RunPipelineOutput,
} from './eval-pipeline.js';
// P6-2: A2A-native supervisor
export {
  weaveA2ASupervisor,
  createInMemoryA2ATaskStore,
  createA2ATaskStore,
  type WeaveA2ASupervisorOptions,
  type WeaveA2ASupervisor,
  type A2ATaskStore,
} from './a2a-supervisor.js';
// Phase 8: Agentic Plan Caching (G-10) — reuse structured plan templates.
export {
  createAgentPlanCache,
  createPlanCacheMetrics,
  type AgentPlan,
  type AgentPlanCache,
  type AgentPlanCacheOptions,
  type AgentPlanCacheMetrics,
  type PlanScopeOptions,
  type PlanStoreOptions,
} from './plan-cache.js';
// Swarm: a group of agents on one task (plan, fan out, join, check) under hard limits.
export * from './swarm/index.js';
// Ending a turn from inside a tool (questions, held writes, hand-overs).
export { EndTurnSignal, endTurnOf, type EndTurnInfo } from './end-turn.js';
// Interaction primitives: ask the person, hand over, confirm a write.
export {
  createAskPersonTool,
  createHandoffTool,
  answerSpecOf,
  questionOf,
  answerFits,
  answerToText,
  canonicalJson,
  digestToolCall,
  createPendingToolCall,
  confirmDecision,
  runConfirmedToolCall,
  heldForConfirmationText,
  declinedText,
  changeText,
  expiredText,
  mismatchText,
  ASKED_TEXT,
  ASK_PERSON_PARAMETERS,
  SECRET_PATTERN,
  DEFAULT_CONFIRM_TTL_MS,
  type AnswerSpec,
  type PersonQuestion,
  type PersonAnswer,
  type AskPayload,
  type HandoffPayload,
  type AskPersonToolOptions,
  type HandoffToolOptions,
  type PendingToolCall,
  type PendingToolCallInput,
  type ConfirmChoice,
  type ConfirmTap,
  type ConfirmDecision,
  type ConfirmEvidence,
  type ConfirmWrapper,
  type RunConfirmedOptions,
  type ConfirmedRunOutcome,
} from './person-tools.js';
// Skill sessions: one agent conversation with a person, carried across requests.
export {
  weaveSkillSession,
  createInMemorySkillRunStore,
  thinkingModelOptions,
  thinkingReasoning,
  skillModelOptions,
  skillDirectToolLimit,
  type SkillSession,
  type SkillSessionOptions,
  type SkillSessionSpec,
  type SkillThinking,
  type SkillToolCall,
  type SkillRun,
  type SkillRunStatus,
  type SkillRunPending,
  type SkillRunStore,
  type SeenValue,
  type SkillTurnInput,
  type SkillTurnOutcome,
  type SkillTurnFailure,
} from './skill-session.js';
// One agent, any model: adapt a model to its capability profile (prompted tools, one call, structure, reasoning).
export {
  adaptModelForAgent,
  adaptReasoningRequest,
  promptedToolInstructions,
  readPromptedReply,
  toolTurnsAsText,
  estimateRequestTokens,
  fitToContext,
  type AdaptModelOptions,
  type ModelAdaptEvent,
  type PromptedReply,
} from './model-adapter.js';
// Subagents: inside one turn, the lead hands bounded briefs to a few read-only agents at once, then joins them.
export {
  weaveSubagentTool,
  PROPOSE_WRITE_TOOL,
  type SubagentTool,
  type SubagentToolOptions,
  type SubagentBrief,
  type SubagentStatus,
  type SubagentProposal,
  type SubagentUsage,
  type SubagentResult,
  type SubagentCallResult,
  type SubagentRefusal,
  type SubagentModelChoice,
  type SubagentEvent,
} from './subagents.js';
