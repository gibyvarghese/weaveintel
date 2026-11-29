// SPDX-License-Identifier: MIT
// @weaveintel/tools/actions — governed actions as model tools and as an MCP manifest.
export {
  ACTION_TOOL_KIND,
  ACTION_RISK_TIERS,
  type ActionRiskTier,
  type ActionIdempotencyClass,
  type ActionDescriptorLike,
  type ActionOverlayLike,
  type ActionCatalogEntryLike,
  type ActionToolRow,
  type ActionCallSurface,
  type ActionCall,
  type ActionOutcome,
  type ActionDispatch,
  type ActionToolSkip,
} from './types.js';
export { PROVIDER_SAFE_TOOL_NAME, MAX_TOOL_NAME_LENGTH, isProviderSafeToolName, actionToolName } from './names.js';
export {
  ActionToolConfigError,
  toolRiskLevelOf,
  bindActionTool,
  planActionTools,
  toolFromBinding,
  actionTool,
  actionTools,
  type ActionToolOptions,
  type ActionToolBinding,
  type ActionToolSelection,
} from './adapter.js';
export {
  ACTION_TOOL_META_KEY,
  buildActionManifest,
  type ActionScopePolicy,
  type ActionManifestOptions,
  type ActionManifestEntry,
  type ActionManifest,
} from './manifest.js';
