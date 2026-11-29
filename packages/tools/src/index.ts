// SPDX-License-Identifier: MIT
// @weaveintel/tools — Public API
export {
  type ExtendedToolDescriptor,
  type ToolHealthStats,
  type ToolHealthTracker,
  type ToolTestCase,
  type ToolTestResult,
  type ExtendedToolRegistry,
  describeT as weaveToolDescriptor,
  createHealthTracker as weaveHealthTracker,
  runToolTests as weaveRunToolTests,
  createExtendedToolRegistry as weaveExtendedToolRegistry,
  toolsToMCPDefinitions,
  createMCPToolHandler,
} from './registry.js';

export {
  type PolicyResolutionContext,
  type ToolPolicyResolver,
  type ToolAuditEmitter,
  type ToolRateLimiter,
  type ToolApprovalGate,
  type ApprovalDecision,
  type PolicyEnforcedToolOptions,
  DEFAULT_TOOL_POLICY,
  InMemoryToolPolicyResolver,
  noopAuditEmitter,
  ToolPolicyViolationError,
  ToolPolicyConfigError,
  assertToolRiskLevels,
  resolveEffectivePolicy,
  createPolicyEnforcedTool,
  createPolicyEnforcedRegistry,
} from './policy.js';

export {
  type OutboundNetworkPolicy,
  isPrivateHostLiteral,
  validateOutboundUrl,
  readResponseTextLimited,
} from './net-guard.js';

export {
  type ToolEmbedFn,
  type RankToolsOptions,
  type DeferredToolRegistryOptions,
  type DeferredToolRegistry,
  FIND_TOOLS,
  DEFAULT_DIRECT_TOOL_LIMIT,
  toolSearchTokens,
  fuseToolRankings,
  rankTools,
  createDeferredToolRegistry,
} from './tool-search.js';

export {
  type ToolEffect,
  type ReferenceField,
  type SeenValue,
  type SeenSet,
  type ProvenanceProblem,
  type ProvenanceCheckOptions,
  type SeenValuesOptions,
  type ProvenanceGuardOptions,
  REFERENCE_KEYWORD,
  VALUE_NOT_SEEN,
  toolEffectOf,
  riskLevelForEffect,
  referenceProperty,
  referenceFieldsOf,
  provenanceProblem,
  seenValuesOf,
  createProvenanceGuardedTool,
  createProvenanceGuardedRegistry,
} from './provenance.js';
