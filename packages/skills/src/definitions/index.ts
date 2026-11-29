// SPDX-License-Identifier: MIT
/**
 * @weaveintel/skills/definitions — agents and skills as tenant-scoped, versioned rows.
 *
 * - `createDefinitionRegister`: create, save drafts (whole spec or merge patch), check, submit, publish, roll back,
 *   pause, retire, remove; approvals are configuration (default none, two to remove for good).
 * - Prompt bindings: link a skill or agent to a prompt-library prompt, pinned or following its live version.
 * - `toSkillDefinition` / `planAgent`: published rows into what runs, with provenance.
 * - `definitionTools`: the register as model tools, so an assistant can draft from a description (never publish).
 * - The store port, an in-memory store, row codecs and columns for a host's own tables, and a conformance contract.
 */
export * from './types.js';
export {
  DEFINITION_KEY_RE,
  isDefinitionKey,
  isDefinitionKind,
  validateSpec,
  validateSkillSpec,
  validateAgentSpec,
  validatePromptBinding,
  generateOutputContract,
  outputContractOf,
  blocksSave,
  blocksPublish,
} from './validate.js';
export { canonicalJson, contentHash, diffSpecs, mergePatch } from './util.js';
export {
  createInMemoryDefinitionStore,
  DEFINITION_COLUMNS,
  DEFINITION_VERSION_COLUMNS,
  definitionToRow,
  definitionFromRow,
  versionToRow,
  versionFromRow,
  type DefinitionStore,
  type DefinitionListFilter,
  type DefinitionColumn,
} from './store.js';
export {
  createDefinitionRegister,
  type DefinitionRegister,
  type DefinitionRegisterOptions,
  type DefinitionCall,
  type DefinitionWithVersion,
  type DefinitionCheckReport,
  type ResolvedDefinition,
  type PublishCheck,
} from './register.js';
export {
  createInMemoryPromptSource,
  resolvePromptBinding,
  checkPromptBinding,
  bindPromptValues,
  type PromptSource,
  type PromptSourceEntry,
  type PromptBindingInputs,
  type ResolvedPromptBinding,
} from './prompt-binding.js';
export { toSkillDefinition, planAgent, autonomyFor, type AgentPlan, type AgentPlanResult, type PlanAgentOptions, type PlanProvenance } from './hydrate.js';
export { definitionTools, type DefinitionToolsOptions } from './tools.js';
export { runDefinitionStoreContract, definitionContractPassed, type DefinitionContractCheck } from './contract.js';
