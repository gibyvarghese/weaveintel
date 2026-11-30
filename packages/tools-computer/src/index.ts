// SPDX-License-Identifier: MIT
/**
 * @weaveintel/tools-computer: computer-use tools for any `weaveAgent`.
 *
 *   createCuaToolRegistry(opts)       the `computer`, `bash` and `str_replace_editor` tools as a ToolRegistry
 *   createComputerUseTools(opts)      the same tools as `UiTool[]` (effect per call, a describable pending step)
 *   wrapModelForCua(model, opts)      a model that sends Anthropic's native computer-use tool definitions
 *   isComputerUseAvailable(opts)      whether something can take screenshots and perform actions here
 *
 * The tools take the shared safety hooks from `@weaveintel/tools/ui-safety` (allowed hosts, step confirmation,
 * credential references, untrusted output), the same ones `@weaveintel/tools-browser` takes.
 */
export {
  createCuaToolRegistry,
  createComputerUseTools,
  computerActionEffect,
  CUA_TOOL_NAMES,
  type CuaToolName,
  type CuaToolRegistryOptions,
} from './registry.js';
export { wrapModelForCua, type WrapModelForCuaOptions } from './wrap-model.js';
export {
  isComputerUseAvailable,
  probeComputerUse,
  type ComputerUseAvailability,
  type ComputerUseProbeOptions,
} from './availability.js';
