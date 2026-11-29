// SPDX-License-Identifier: MIT
// The computer-use registry and model wrapper moved to @weaveintel/tools-computer; this package re-exports them.
import { describe, it, expect } from 'vitest';
import * as toolsComputer from '@weaveintel/tools-computer';
import { createCuaToolRegistry, wrapModelForCua, createCuaWeaveAgent } from '../index.js';

describe('computer-use re-exports', () => {
  it('re-exports the same functions as @weaveintel/tools-computer', () => {
    expect(createCuaToolRegistry).toBe(toolsComputer.createCuaToolRegistry);
    expect(wrapModelForCua).toBe(toolsComputer.wrapModelForCua);
  });
  it('the registry still holds the three tools, in order', () => {
    expect(createCuaToolRegistry().list().map((t) => t.schema.name)).toEqual(['computer', 'bash', 'str_replace_editor']);
  });
  it('createCuaWeaveAgent still builds an agent over the moved registry', () => {
    const model = { info: { provider: 't', modelId: 't', capabilities: new Set() }, capabilities: new Set(), hasCapability: () => true, generate: async () => { throw new Error('unused'); } };
    const agent = createCuaWeaveAgent({ model: model as never, config: { max_steps: 3 } });
    expect(agent.config.name).toBe('cua-agent');
  });
});
