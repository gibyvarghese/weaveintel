// SPDX-License-Identifier: MIT
// @weaveintel/core — Public API
// The core package exports all contracts, types, and runtime utilities.
// It has ZERO vendor dependencies. Provider packages depend on core, never the reverse.

// UUID v7 — time-ordered UUID generator. Use for every persisted DB row id and
// every in-memory record id that may be persisted later. Never use crypto.randomUUID
// for new ID minting in package-level code.
export { newUUIDv7 } from './uuid.js';

// Run-event stream contract (Phase 0). Single source of truth for the run-event
// wire envelope, the canonical event-kind taxonomy, and default stream tuning —
// shared by the host application's server executor and the @weaveintel/client reducer so
// producer and consumer never drift. The DB `run_stream_config` seeds from these.
export {
  type RunEventEnvelope,
  type RunEventKind,
  type TerminalRunEventKind,
  type RunStreamConfig,
  type RunUsage,
  type RunStep,
  type RunArtifactRef,
  type RunCitation,
  type RunDiagnostic,
  type RunApprovalRequest,
  type RunApprovalResolution,
  type RunObjectDelta,
  type RunObjectComplete,
  type RunFilePart,
  type RunPresenceParticipant,
  type RunPresenceSnapshot,
  RUN_EVENT_KINDS,
  TERMINAL_RUN_EVENT_KINDS,
  RUN_STREAM_CONFIG_DEFAULTS,
  isTerminalRunEventKind,
  isKnownRunEventKind,
  reconnectBackoffMs,
} from './run-events.js';

// Canonical SSE byte→event decoder (Collaboration Phase 0 — de-duplicated from
// client + a2a + the consuming app's UI into this one browser-safe primitive).
export {
  parseSseStream,
  SseStallError,
  type SseEvent,
  type ParseSseOptions,
} from './sse-parser.js';

// Canonical SSE WRITER — the emit half of the transport (Collaboration Phase 6).
// One way to format resumable (`id:`/`retry:`) SSE frames + keepalives, shared by
// the host application's run-stream route and the a2a server.
export {
  type SseSink,
  type SseFrame,
  SSE_RESPONSE_HEADERS,
  formatSseFrame,
  formatSseComment,
  writeSseFrame,
  writeSseComment,
  resolveResumeCursor,
} from './sse-writer.js';

// JSON Patch (RFC 6902) + JSON Pointer (RFC 6901) — the wire format for AG-UI
// `STATE_DELTA` collaborative-state updates (Collaboration Phase 6).
export {
  type JsonPatchOp,
  type JsonPatch,
  parsePointer,
  toPointer,
  applyJsonPatch,
  diffJsonPatch,
} from './json-patch.js';

// Run-lifecycle substrate (Collaboration Phase 0 — relocated from
// @weaveintel/collab). The PORTS (RunRegistry / RunJournal) + a reference
// KV adapter; a host application's SQL tables are another adapter behind the same ports.
export {
  type RunRegistry,
  type RunListFilter,
  type KvRunRegistryOptions,
  createKvRunRegistry,
} from './run-registry.js';
export {
  type RunJournal,
  type RunJournalAppendOptions,
  type RunJournalReadOptions,
  type KvRunJournalOptions,
  createKvRunJournal,
  RunCursorTooOldError,
  RUN_JOURNAL_DEFAULTS,
} from './run-journal.js';
// Shared conformance suites — every adapter (KV here, SQL in the host app) runs these.
export {
  type ContractTestApi,
  runRegistryContract,
  runJournalContract,
} from './run-substrate-contract.js';

// Structured logger (A-8). Replace bare console.* with WeaveLogger for level
// filtering, structured fields, and request correlation.
export {
  type WeaveLogger,
  defaultLogger,
  setDefaultLogger,
  createLogger,
} from './logger.js';

// Outbound-network safety guard. Every package that calls fetch() must validate
// destinations against SSRF (cloud metadata, RFC1918, DNS rebinding) and follow
// redirects manually so each hop is re-validated.
export {
  type OutboundUrlPolicy,
  type OutboundLookup,
  assertSafeOutboundUrl,
  followRedirectsSafely,
  validateResolvedAddress,
  pinnedFetch,
  pinnedLookup,
} from './net-guard.js';

// Hardened egress client (Phase 1 — single source of truth for outbound HTTP).
// Replaces the 13 hand-rolled `_fetch.ts` files. Provider/tool packages bind a
// closure with their `errorTag` via `createHardenedFetch({ errorTag, ... })`
// instead of re-implementing the timeout/size/redirect/SSRF pipeline.
// Streaming consumers (SSE/NDJSON) use the returned `fetchStream` or
// `assertSafe` to keep the SSRF guard without the outer timeout/size cap.
export {
  type HardenedFetchOptions,
  type HardenedFetchDefaults,
  assertSafeForEgress,
  hardenedFetch,
  createHardenedFetch,
} from './hardened-fetch.js';

// Ambient cross-cutting runtime (Phase 2). One object that bundles egress,
// tracer, secrets, audit, persistence, resilience so no call site constructs
// these ad-hoc. ExecutionContext.runtime carries it; features that declare
// `requires: [...]` are asserted against it at registration / invocation.
export {
  type WeaveRuntime,
  type WeaveRuntimeOptions,
  type RuntimeEgressSlot,
  type RuntimePersistenceSlot,
  type RuntimeKvStore,
  type RuntimeResilienceSlot,
  type RuntimeGuardrailsSlot,
  type RuntimeEncryptionSlot,
  type RuntimeRoutingSlot,
  type RuntimeCostSlot,
  type RuntimeMemorySlot,
  type RuntimeComplianceSlot,
  type RuntimeIdentitySlot,
  type RuntimeCacheSlot,
  RuntimeCapabilities,
  weaveRuntime,
  assertRuntimeRequires,
  describeRuntimeCapabilities,
  weaveAudit,
  weaveLogSafetyDowngrade,
  weaveInMemoryPersistence,
  // Phase 5 — security depth
  assertTlsFloor,
  createDurableAuditLogger,
  createRedactingAuditLogger,
} from './runtime.js';

// Secret resolution (Phase 2). Apps and packages MUST resolve secrets via
// `runtime.secrets` rather than reading `process.env` ad-hoc, so vault /
// per-tenant overrides can plug in without touching call sites.
export {
  type EnvSecretResolverOptions,
  envSecretResolver,
  inMemorySecretResolver,
  chainSecretResolvers,
  requireSecret,
} from './secrets.js';

// Capability system
export {
  type CapabilityId,
  type CapabilityDescriptor,
  type HasCapabilities,
  Capabilities,
  capabilityId,
  createCapabilitySet as weaveCapabilities,
} from './capabilities.js';

// Execution context
export {
  type ExecutionContext,
  type ExecutionBudget,
  createExecutionContext as weaveContext,
  childContext as weaveChildContext,
  isExpired,
  deadlineSignal,
  withTimeoutSignal,
} from './context.js';

// Error model
export {
  type ErrorCode,
  WeaveIntelError,
  normalizeError,
} from './errors.js';

// Error classification (Phase 1 of shared resilience pipeline)
export {
  type ErrorClass,
  type ClassifiedError,
  parseRetryAfterMs,
  httpStatusToErrorCode,
  classifyError,
} from './error-classifier.js';

// Event system
export {
  type WeaveEvent,
  type EventHandler,
  type EventFilter,
  type EventBus,
  type Unsubscribe,
  EventTypes,
  createEventBus as weaveEventBus,
  createEvent as weaveEvent,
} from './events.js';

// Middleware pipeline
export {
  type Middleware,
  Pipeline as WeavePipeline,
  composeMiddleware as weaveMiddleware,
  timeoutMiddleware as weaveTimeout,
  retryMiddleware as weaveRetry,
} from './middleware.js';

// Plugin registry
export {
  type PluginDescriptor,
  type PluginType,
  type Plugin,
  type PluginRegistry,
  createPluginRegistry as weavePluginRegistry,
} from './registry.js';

// Model contracts
export {
  type Role,
  type TextContent,
  type ImageContent,
  type AudioContent,
  type FileContent,
  type ContentPart,
  type Message,
  type ToolDefinition,
  type ToolCall,
  type ToolResult,
  type JsonSchema,
  type ResponseFormat,
  type ModelRequest,
  type ModelResponse,
  type TokenUsage,
  type StreamChunk,
  type ModelStream,
  type ModelInfo,
  type Model,
  type EmbeddingRequest,
  type EmbeddingResponse,
  type EmbeddingModel,
  type EmbeddingInput,
  type MultimodalEmbeddingRequest,
  type EmbeddingVector,
  type MultimodalEmbeddingResponse,
  type MultimodalEmbeddingModel,
  type RerankRequest,
  type RerankResult,
  type RerankResponse,
  type RerankerModel,
  type ImageGenerationRequest,
  type GeneratedImage,
  type ImageGenerationResponse,
  type ImageModel,
  type SpeechRequest,
  type TranscriptionRequest,
  type TranscriptSegment,
  type TranscriptionResult,
  type AudioModel,
  type ReasoningPart,
  type ReasoningRequest,
} from './models.js';

// Model capability profiles (what a model or connection can read and do, as data)
export {
  ModelFeatures,
  documentFeature,
  textOnlyProfile,
  featureForPart,
  requiredFeatures,
  profileSupports,
  missingFeatures,
  profileFeatures,
  featureLabel,
  profileFromCapabilities,
  capabilitiesFromProfile,
  UnsupportedContentError,
  isUnsupportedContentError,
  unsupportedPart,
  assertProfileSupports,
  asMultimodalEmbeddingModel,
  WEAKEST_AGENT,
  agenticOf,
  replayableReasoning,
  splitThinkTags,
  fencedBlocks,
  createThinkTagFilter,
  type ThinkTagFilter,
  type AgenticProfile,
  type ModelFeature,
  type ModelCapabilityProfile,
  type ProbeEvidence,
  type AgentProbeCase,
} from './model-profile.js';
export {
  probeModelProfile,
  buildProbePdfBase64,
  PROBE_RED_PNG_BASE64,
  PROBE_PDF_CODE,
  PROBE_TOOL_VALUE,
  type ProbeOptions,
  type ProbeResult,
  type ProbeAudioSample,
} from './conformance-probe.js';

// Tool contracts
export {
  type ToolSchema,
  type ToolInput,
  type ToolOutput,
  type Tool,
  type ToolPolicy,
  type PolicyDecision,
  type ToolRegistry,
  createToolRegistry as weaveToolRegistry,
  defineTool as weaveTool,
} from './tools.js';

// Document contracts
export {
  type Document,
  type DocumentChunk,
  type DocumentMetadata,
  type SourceReference,
  type Provenance,
  type AccessPolicy,
} from './documents.js';

// Connector contracts
export {
  type ConnectorConfig,
  type ConnectorAuth,
  type ConnectorListOptions,
  type ConnectorListResult,
  type ConnectorListItem,
  type ConnectorReadOptions,
  type ConnectorSearchOptions,
  type ConnectorWatchEvent,
  type Connector,
  type ListableConnector,
  type ReadableConnector,
  type SearchableConnector,
  type WatchableConnector,
  type SyncableConnector,
  isListable,
  isReadable,
  isSearchable,
  isWatchable,
  isSyncable,
} from './connectors.js';

// Vector store & retrieval contracts
export {
  type VectorStoreConfig,
  type VectorRecord,
  type VectorSearchOptions,
  type VectorSearchResult,
  type VectorStore,
  type RetrievalQuery,
  type RetrievalResult,
  type Retriever,
  type ChunkingStrategy,
  type ChunkerConfig,
  type Chunker,
  type IndexerConfig,
  type Indexer,
} from './vectorstore.js';

// Agent contracts
export {
  type AgentConfig,
  type AgentInput,
  type AgentResult,
  type AgentStep,
  type AgentUsage,
  type Agent,
  type AgentStepEvent,
  type SupervisorConfig,
  type DelegationRequest,
  type DelegationResult,
  type AgentRuntime,
  type AgentMemory,
  type AgentPolicy,
  // Reasoning-quality strategies (W1–W5)
  type CritiqueResult,
  type Critic,
  type VerifyResult,
  type Verifier,
  type EnsembleCandidate,
  type ConflictResolver,
} from './agents.js';

// Memory contracts
export {
  type MemoryEntry,
  type MemoryType,
  type MemoryStore,
  type MemoryQuery,
  type MemoryFilter,
  type MemoryPolicy,
  type MemoryRetentionPolicy,
  type ConversationMemory,
  type SemanticMemory,
  type EntityMemory,
  type WorkingMemoryPatch,
  type WorkingMemorySnapshot,
  type WorkingMemory,
  type CompressionInput,
  type CompressionArtefact,
  type ContextCompressor,
  type ConsolidationInput,
  type ConsolidationResult,
  type MemoryConsolidator,
} from './memory.js';

// Security contracts
export {
  type RedactionResult,
  type Detection,
  type Redactor,
  type RedactionPolicy,
  type RedactionPattern,
  type ClassificationResult,
  type ClassificationLabel,
  type ContentClassifier,
  type PolicyEvaluation,
  type PolicyRule,
  type PolicyInput,
  type PolicyEngine,
  type AccessEvaluator,
  type AuditEntry,
  type AuditLogger,
  type SecretResolver,
} from './security.js';

// Observability contracts
export {
  type Span,
  type Tracer,
  type TraceSink,
  type SpanRecord,
  type SpanEvent,
  type CapabilityKind,
  type CapabilityEvaluationTelemetry,
  type CapabilityContractTelemetry,
  type CapabilityTelemetrySummary,
  type CapabilityTelemetryStage,
  type UsageRecord,
  type UsageTracker,
  type RunLog,
  type StepLog,
} from './observability.js';
export {
  setDefaultTracer as weaveSetDefaultTracer,
  getDefaultTracer as weaveGetDefaultTracer,
  resolveTracer as weaveResolveTracer,
} from './observability-runtime.js';

// Admin capability schema helpers
export {
  type AdminFieldSaveTransform,
  type AdminFieldDef,
  type AdminTabDef,
  type AdminTabGroup,
  type AdminTabMap,
  normalizeAdminTabsForModelDiscovery,
} from './admin-capabilities.js';

// MCP contracts
export {
  type MCPToolDefinition,
  type MCPToolCallRequest,
  type MCPToolCallResponse,
  type MCPContent,
  type MCPStreamEventType,
  type MCPStreamEvent,
  type MCPToolCallStreamOptions,
  type MCPCapabilityKind,
  type MCPCapabilitySummary,
  type MCPCapabilityDetails,
  type MCPCapabilityDiscoveryQuery,
  type MCPCapabilityDiscoveryPage,
  type MCPComposableCallStep,
  type MCPComposableCallPlan,
  type MCPComposableStepResult,
  type MCPComposableCallResult,
  type MCPResource,
  type MCPResourceContent,
  type MCPPrompt,
  type MCPPromptArgument,
  type MCPPromptMessage,
  type MCPTransport,
  type MCPClient,
  type MCPServerConfig,
  type MCPServer,
  type MCPToolHandler,
  type MCPResourceHandler,
  type MCPPromptHandler,
} from './mcp.js';

// A2A contracts (v1.0)
export {
  // Types — current
  type A2ATaskState,
  type A2APart,
  type A2AArtifact,
  type A2AMessage,
  type A2ATaskStatusObj,
  type A2ATask,
  type A2ATaskSendParams,
  type A2ASendConfiguration,
  type TaskStatusUpdateEvent,
  type TaskArtifactUpdateEvent,
  type A2AStreamEvent,
  type A2APushNotificationConfig,
  type A2APushNotificationConfigEntry,
  type AgentInterface,
  type AgentCapabilityExtension,
  type AgentCapabilities,
  type AgentSecurityScheme,
  type AgentCardSignature,
  type AgentSkill,
  type AgentCard,
  type A2AListTasksFilter,
  type A2ATaskPage,
  type A2AClient,
  type A2AServer,
  type InternalA2ABus,
  // Helpers
  a2aPartText,
  a2aPartsText,
  a2aTaskOutputText,
  makeCompletedA2ATask,
  makeFailedA2ATask,
  // Deprecated — kept for backward compat
  type A2ATaskStatus,
  type AgentAuthentication,
  type A2ATaskLegacy,
  type A2ATaskResult,
} from './a2a.js';

// Eval contracts
export {
  type EvalDefinition,
  type EvalType,
  type Assertion,
  type AssertionType,
  type EvalCase,
  type EvalResult,
  type AssertionResult,
  type EvalSuiteResult,
  type EvalRunner,
} from './evals.js';

// Responses API contracts (agentic loop)
export {
  type ResponseModel,
  type ResponseRequest,
  type ResponseResult,
  type ResponseInputItem,
  type ResponseOutputItem,
  type ResponseToolDefinition,
  type ResponseStreamEvent,
  type ResponseTextFormat,
} from './responses.js';

// File storage contracts
export {
  type FileStorage,
  type FileUploadRequest,
  type FileObject,
  type FilePurpose,
  type FileListOptions,
} from './files.js';

// Moderation contracts
export {
  type ModerationModel,
  type ModerationRequest,
  type ModerationResponse,
  type ModerationResult,
  type ModerationCategory,
  type ModerationInput,
} from './moderation.js';

// Fine-tuning contracts
export {
  type FineTuningProvider,
  type FineTuneRequest,
  type FineTuneJob,
  type FineTuneEvent,
  type FineTuneStatus,
  type FineTuneHyperparameters,
  type FineTuneListOptions,
} from './finetuning.js';

// Managed vector store contracts
export {
  type ManagedVectorStore,
  type ManagedVectorStoreConfig,
  type ManagedVectorStoreInfo,
  type ManagedVectorStoreFile,
  type ManagedVectorSearchOptions,
  type ManagedVectorSearchResult,
  type ManagedChunkingStrategy,
  type ManagedFileBatch,
} from './managed-vectorstore.js';

// Workflow orchestration contracts
export {
  type WorkflowStepType,
  type WorkflowStep,
  type WorkflowDefinition,
  type WorkflowOutputContract,
  type WorkflowRunStatus,
  type WorkflowState,
  type WorkflowStepResult,
  type WorkflowRun,
  type WorkflowCheckpoint,
  type WorkflowTriggerType,
  type WorkflowTrigger,
  type WorkflowScheduler,
  type WorkflowPolicy,
  type WorkflowCompensation,
  type WorkflowEventType,
  type WorkflowEvent,
  type StepContext,
  type ApprovalStatus,
  type WorkflowApprovalTask,
  type WorkflowEngine,
  // Phase W4 — Durability and Recovery
  type WorkflowAuditEvent,
  type WorkflowAuditLog,
  type SleepRecord,
  type DurableSleepStore,
  // Phase W5 — Governance
  WorkflowConcurrencyError,
  WorkflowRateLimitError,
  // Phase W6 — Observability and DX
  type SpanStatus,
  type WorkflowSpan,
  type RunTrace,
  type WorkflowSpanEmitter,
  type LintSeverity,
  type LintResult,
  type WorkflowGraphNode,
  type WorkflowGraphEdge,
  type WorkflowGraph,
  type ReplayRunOpts,
  // ─── Phase W7 — Dynamic Graph ────────────────────────────
  type DynamicExpansion,
} from './workflows.js';

// Phase 5 — Capability Policy Bindings
export {
  type CapabilityBindingKind,
  type CapabilityPolicyKind,
  type CapabilityPolicyBinding,
  resolveCapabilityBinding,
} from './capability-policy.js';

// Guardrail & governance contracts
export {
  type GuardrailDecision,
  type GuardrailStage,
  type GuardrailType,
  type GuardrailResult,
  type GuardrailEvaluationContext,
  type AsyncGuardrailContext,
  type Guardrail,
  type GuardrailPipeline,
  type RiskLevel,
  type RiskClassifier,
  type ConfidenceGate,
  type ActionGate,
  type GovernanceRule,
  type GovernanceContext,
  type RuntimePolicy,
  type EscalationTrigger,
  type EscalationPolicy,
  type EscalationResult,
  type GuardrailResolverContext,
  type GuardrailResolver,
  type GuardrailRevision,
  type GuardrailRevisionStore,
  type ConditionNode,
} from './guardrails.js';

// Human-in-the-loop contracts
export {
  type HumanTaskStatus,
  type HumanTaskType,
  type HumanTaskPriority,
  type TaskProvenance,
  type HumanTask,
  type ApprovalTask,
  type ReviewTask,
  type EscalationTask,
  type HumanDecision,
  type HumanTaskQueue,
  type HumanTaskFilter,
  type HumanTaskPolicy,
} from './human-tasks.js';

// Completion contracts
export {
  type TaskContract,
  type AcceptanceCriteria,
  type CompletionContract,
  type CompletionReport,
  type ValidationResult,
  type EvidenceBundle,
  type EvidenceItem,
  type TaskOutcomeStatus,
  type TaskOutcome,
  type FailureReason,
  type CompletionValidator,
} from './contracts.js';

// Prompt management contracts
export {
  type PromptDefinition,
  type PromptKind,
  type PromptStatus,
  type PromptVersion,
  type PromptVersionBase,
  type PromptVariable,
  type PromptVariableType,
  type PromptTemplate,
  type PromptRegistry,
  type InstructionBundle,
  type PromptVariant,
  type PromptExperiment,
  type PromptResolver,
  type PromptOwner,
  type PromptModelCompatibility,
  type PromptExecutionDefaults,
  type PromptFrameworkSection,
  type PromptFrameworkRef,
  type PromptOutputContractRef,
  type PromptExample,
  type PromptRoute,
  type PromptChainStep,
  type StructuredPromptMessage,
  type TemplatePromptVersion,
  type FewShotPromptVersion,
  type StructuredPromptVersion,
  type ChainPromptVersion,
  type RouterPromptVersion,
  type JudgePromptVersion,
  type OptimizerPromptVersion,
  type ModalityPresetPromptVersion,
} from './prompts.js';

// LLM-callable component contracts
export {
  type CallableKind,
  type CallableDescriptor,
  type CallableDescriptionValidationOptions,
  type CallableDescriptionValidationResult,
  normalizeCallableDescription,
  validateCallableDescription,
} from './callables.js';

// Model routing contracts
export {
  type RoutingDecision,
  type RoutingStrategy,
  type RoutingPolicy,
  type RoutingConstraints,
  type ModelHealth,
  type ModelScore,
  type RoutingContext,
  type ModelRouter,
  type FallbackPlan,
  type OutputModality,
  type OptimisationStrategy,
  type TaskTypeInferenceSource,
  type TaskTypeInferenceHints,
  type ToolDescriptor as RoutingToolDescriptor,
  type ModelCapabilityRow,
} from './routing.js';

// Cache contracts
export {
  type CacheStore,
  type ScannableCacheStore,
  type ClosableCacheStore,
  type CacheMetrics,
  type CacheStatsSnapshot,
  isScannableCacheStore,
  type SemanticCache,
  type SemanticCacheHit,
  type SemanticCacheFindOptions,
  type SemanticCacheStoreOptions,
  type CacheScopeType,
  type CachePolicy,
  type CacheKeyBuilder,
  type CacheInvalidationRule,
  type CacheScope,
} from './cache.js';

// Identity & access contracts
export {
  type RuntimeIdentity,
  type IdentityContext,
  type DelegationContext,
  type AccessDecisionResult,
  type PermissionDescriptor,
  type AccessDecision,
  type SecretScope,
  type AccessTokenResolver,
} from './identity.js';

// Tool lifecycle contracts
export {
  type ToolRiskLevel,
  type ToolDescriptor,
  type ToolVersion,
  type ToolLifecyclePolicy,
  type ToolTestCase,
  type ToolTestResult,
  type ToolTestHarness,
  type ToolHealth,
  type ToolExecutionPolicy,
  type ToolPolicyViolationReason,
  type EffectiveToolPolicy,
  type ToolAuditOutcome,
  type ToolAuditEvent,
} from './tool-lifecycle.js';

// Replay & evaluation contracts
export {
  type ReplayScenario,
  type ReplayEngine,
  type ReplayResult,
  type BenchmarkSuite,
  type EvalScenario,
  type EvalRegression,
  type RegressionItem,
  type ComparisonRun,
  type GoldenCase,
  type RunArtifact,
} from './replay.js';

// Event trigger contracts
export {
  type TriggerType,
  type TriggerDefinition,
  type EventTrigger,
  type TriggerSubscription,
  type EventEnvelope,
  type TriggerHandler,
  type EventDrivenWorkflowBinding,
} from './triggers.js';

// Multi-tenancy contracts
export {
  type ConfigScopeLevel,
  type ConfigScope,
  type EffectiveConfig,
  type ConfigResolver,
  type OverrideLayer,
  type EntitlementPolicy,
  type TenantPolicy,
  type TenantCapabilityMap,
} from './tenancy.js';

// Sandbox contracts
export {
  type Sandbox,
  type SandboxPolicy,
  type ExecutionLimits,
  type SandboxResult,
  type ExecutionArtifact,
  type RestrictedEnvironment,
} from './sandbox.js';

// Document extraction contracts
export {
  type DocumentTransformPipeline,
  type DocumentInput,
  type ExtractionStageType,
  type ExtractionStage,
  type ExtractedEntity,
  type ExtractedTask,
  type ExtractedTimeline,
  type ExtractionResult,
  type TransformationArtifact,
} from './extraction.js';

// Collaboration contracts
export {
  type SharedSession,
  type SessionParticipant,
  type CollaborationEventType,
  type CollaborationEvent,
  type SharedContext,
  type RunSubscription,
  type PresenceState,
} from './collaboration.js';

// Plugin system contracts
export {
  type PluginManifest,
  type PluginCapability,
  type PluginCompatibilityResult,
  type PluginTrustLevel,
  type PluginLifecycle,
  type PluginInstaller,
} from './plugins.js';

// Artifact contracts
export {
  type ArtifactType,
  type ArtifactScope,
  type Artifact,
  type ArtifactVersion,
  type ArtifactListFilter,
  type ArtifactStore,
  type ArtifactReference,
  type ArtifactPolicy,
} from './artifacts.js';

// Reliability contracts
export {
  type IdempotencyPolicy,
  type RetryBudget,
  type DeadLetterRecord,
  type ConcurrencyPolicy,
  type BackpressureSignal,
  type HealthStatusState,
  type HealthStatus,
  type HealthCheck,
  type FailureEnvelope,
} from './reliability.js';

// Compliance contracts
export {
  type CompliancePolicy,
  type RetentionRule,
  type DeletionStatus,
  type DeletionRequest,
  type LegalHold,
  type ResidencyConstraint,
  type AuditExport,
  type ConsentFlag,
} from './compliance.js';

// Knowledge graph contracts
export {
  type EntityNode,
  type RelationshipEdge,
  type GraphMemoryStore,
  type EntityLinker,
  type TimelineGraph,
  type GraphRetriever,
} from './graph.js';

// UI event contracts
export {
  type UiEventType,
  type UiEvent,
  type StreamEnvelope,
  type ProgressUpdate,
  type ApprovalUiPayload,
  type CitationPayload,
  type ArtifactPayload,
  type WidgetType,
  type WidgetFallback,
  type WidgetPayload,
} from './ui-events.js';

// Run handle contracts (W1 — platform foundation)
export {
  type RunStatus,
  type RunOrigin,
  type RunHandle,
  type RunEventCursor,
} from './runs.js';

// Notification channel contracts (W1 — platform foundation)
export {
  type NotificationCategory,
  type NotificationMessage,
  type NotificationDelivery,
  type ChannelTarget,
  type NotificationChannel,
} from './notifications.js';

// Surface catalog contracts (W1 — platform foundation)
export {
  type SurfaceCatalogRequest,
  type CatalogEntry,
  type SurfaceCatalog,
  type SurfaceCatalogResolver,
} from './surface-catalog.js';



// Strict address classification for fetching URLs a person supplied (public unicast only)
export { classifyAddress, classifyIPv4, classifyIPv6, isPublicAddress, type AddressClass } from './net-address.js';

// Structured answers on any model (schema downgrade, JSON from text, typed error)
export {
  structuredFallbackRequest,
  structuredInstruction,
  withSystemText,
  jsonFromText,
  StructuredAnswerError,
  isStructuredAnswerError,
} from './model-structured.js';

// Strict structured output (OpenAI and the servers that copy it): a schema strict mode accepts, the answer read back
export { toStrictSchema, dropAddedNulls, readStrictAnswer } from './strict-schema.js';
