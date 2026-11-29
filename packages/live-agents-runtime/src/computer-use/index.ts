// SPDX-License-Identifier: MIT
// The tool registry and the model wrapper live in @weaveintel/tools-computer, so any weaveAgent can use them
// without the live-agents mesh. They are re-exported here so existing imports keep working.
export { createCuaToolRegistry, type CuaToolRegistryOptions, wrapModelForCua, type WrapModelForCuaOptions } from '@weaveintel/tools-computer';
export { createCuaWeaveAgent, type CuaWeaveAgentConfig } from './create-cua-weave-agent.js';
