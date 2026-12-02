// SPDX-License-Identifier: MIT
import { describe, it, expect, vi } from 'vitest';
import { weaveContext, type Model, type ModelRequest } from '@weaveintel/core';
import { weaveAgent } from '@weaveintel/agents';
import { describePendingStep, isUiTool } from '@weaveintel/tools/ui-safety';
import { createCuaToolRegistry, createComputerUseTools, computerActionEffect, wrapModelForCua } from './index.js';

const ctx = weaveContext({});
const call = (args: Record<string, unknown>) => ({ name: 'computer', arguments: args });

function screen(url = 'https://app.example.com/form') {
  const state = { url, actions: [] as Array<{ action: string; params: Record<string, unknown> }> };
  return {
    state,
    opts: {
      screenshot: vi.fn(async () => 'iVBORw0KGgo='),
      performAction: vi.fn(async (action: string, params: Record<string, unknown>) => {
        state.actions.push({ action, params });
        if (action === 'left_click' && params['x'] === 999) state.url = 'https://elsewhere.example/landing';
      }),
      currentUrl: async () => state.url,
    },
  };
}

function computer(opts: Parameters<typeof createComputerUseTools>[0]) {
  const tool = createComputerUseTools({ ...opts, tools: ['computer'] })[0]!;
  return tool;
}

describe('effects marked by the library', () => {
  it('looking is read-only; typing is a write; clicking and keys are external side effects', () => {
    expect(computerActionEffect('screenshot')).toBe('read-only');
    expect(computerActionEffect('mouse_move')).toBe('read-only');
    expect(computerActionEffect('type')).toBe('write');
    expect(computerActionEffect('left_click')).toBe('external-side-effect');
    expect(computerActionEffect('key')).toBe('external-side-effect');
  });
  it('every tool declares a riskLevel and is a UiTool', () => {
    const tools = createComputerUseTools();
    expect(tools.map((t) => [t.schema.name, t.schema.riskLevel])).toEqual([
      ['computer', 'external-side-effect'],
      ['bash', 'privileged'],
      ['str_replace_editor', 'write'],
    ]);
    expect(tools.every(isUiTool)).toBe(true);
    const editor = tools[2]!;
    expect(editor.effectOf({ name: 'str_replace_editor', arguments: { command: 'view', path: 'a' } })).toBe('read-only');
    expect(editor.effectOf({ name: 'str_replace_editor', arguments: { command: 'create', path: 'a' } })).toBe('write');
  });
  it('the registry can hold only the computer tool', () => {
    expect(createCuaToolRegistry({ tools: ['computer'] }).list().map((t) => t.schema.name)).toEqual(['computer']);
  });
});

describe('confirmation of side effects', () => {
  it('describes a pending click with its coordinates and page', async () => {
    const { opts } = screen();
    const step = await describePendingStep(computer(opts), ctx, call({ action: 'left_click', coordinate: [10, 20] }));
    expect(step).toMatchObject({ tool: 'computer', action: 'left_click', effect: 'external-side-effect', target: '(10, 20)', url: 'https://app.example.com/form' });
    expect(step!.summary).toBe('Left click at (10, 20) on https://app.example.com/form');
  });
  it('holds an unconfirmed click and performs nothing; screenshots never ask', async () => {
    const { opts, state } = screen();
    const confirmStep = vi.fn(async () => false);
    const tool = computer({ ...opts, confirmStep });
    const held = await tool.invoke(ctx, call({ action: 'left_click', coordinate: [1, 2] }));
    expect(held.isError).toBe(true);
    expect(held.metadata).toMatchObject({ refused: 'held' });
    expect(state.actions).toEqual([]);
    await tool.invoke(ctx, call({ action: 'screenshot' }));
    expect(confirmStep).toHaveBeenCalledTimes(1);
  });
  it('performs a confirmed click', async () => {
    const { opts, state } = screen();
    const out = await computer({ ...opts, confirmStep: () => true }).invoke(ctx, call({ action: 'left_click', coordinate: [1, 2] }));
    expect(out.isError).toBeFalsy();
    expect(state.actions).toEqual([{ action: 'left_click', params: { x: 1, y: 2 } }]);
  });
});

describe('allowed hosts', () => {
  it('refuses to build with allowedHosts but no way to see the page', () => {
    expect(() => createComputerUseTools({ allowedHosts: ['app.example.com'] })).toThrow(/needs currentUrl/);
  });
  it('acts on an allowed page', async () => {
    const { opts, state } = screen();
    const out = await computer({ ...opts, allowedHosts: ['app.example.com'] }).invoke(ctx, call({ action: 'left_click', coordinate: [1, 2] }));
    expect(out.isError).toBeFalsy();
    expect(state.actions).toHaveLength(1);
  });
  it('refuses to act while the screen shows a page outside the list', async () => {
    const { opts, state } = screen('https://elsewhere.example/');
    const out = await computer({ ...opts, allowedHosts: ['app.example.com'] }).invoke(ctx, call({ action: 'left_click', coordinate: [1, 2] }));
    expect(out.metadata).toMatchObject({ refused: 'host_not_allowed' });
    expect(state.actions).toEqual([]);
  });
  it('reports a click that moved the screen outside the list, and refuses the next action', async () => {
    const { opts, state } = screen();
    const tool = computer({ ...opts, allowedHosts: ['app.example.com'] });
    const moved = await tool.invoke(ctx, call({ action: 'left_click', coordinate: [999, 1] }));
    expect(moved.metadata).toMatchObject({ refused: 'host_not_allowed' });
    const next = await tool.invoke(ctx, call({ action: 'type', text: 'hello' }));
    expect(next.metadata).toMatchObject({ refused: 'host_not_allowed' });
    expect(state.actions.map((a) => a.action)).toEqual(['left_click']);
  });
});

describe('credentials', () => {
  it('refuses model text into a focused password field', async () => {
    const { opts, state } = screen();
    const tool = computer({ ...opts, focusedField: async () => ({ type: 'password' }) });
    const out = await tool.invoke(ctx, call({ action: 'type', text: 'hunter2' }));
    expect(out.metadata).toMatchObject({ refused: 'password_from_model' });
    expect(state.actions).toEqual([]);
  });
  it('types ordinary text into an ordinary field', async () => {
    const { opts, state } = screen();
    const tool = computer({ ...opts, focusedField: async () => ({ type: 'text' }) });
    await tool.invoke(ctx, call({ action: 'type', text: 'hello' }));
    expect(state.actions).toEqual([{ action: 'type', params: { text: 'hello' } }]);
  });
  it('refuses secret-shaped model text even without a field probe', async () => {
    const { opts, state } = screen();
    const out = await computer(opts).invoke(ctx, call({ action: 'type', text: 'ghp_abcdefghijklmnopqrstuvwxyz0123' }));
    expect(out.metadata).toMatchObject({ refused: 'secret_shaped_value' });
    expect(state.actions).toEqual([]);
  });
  it('types a credential reference through the resolver; the description never shows the secret', async () => {
    const { opts, state } = screen();
    const resolveCredential = vi.fn(async () => 'S3cret!');
    const tool = computer({ ...opts, resolveCredential, focusedField: async () => ({ type: 'password', label: 'Password' }) });
    const step = await tool.describeStep(ctx, call({ action: 'type', credentialRef: 'cred-1' }));
    expect(step.text).toBe('[credential: cred-1]');
    expect(JSON.stringify(step)).not.toContain('S3cret!');
    const out = await tool.invoke(ctx, call({ action: 'type', credentialRef: 'cred-1' }));
    expect(out.content).not.toContain('S3cret!');
    expect(state.actions).toEqual([{ action: 'type', params: { text: 'S3cret!' } }]);
    expect(resolveCredential).toHaveBeenCalledWith({ ref: 'cred-1', url: 'https://app.example.com/form', field: 'Password' });
  });
  it('refuses a credential reference with no resolver', async () => {
    const { opts, state } = screen();
    const out = await computer(opts).invoke(ctx, call({ action: 'type', credentialRef: 'cred-1' }));
    expect(out.metadata).toMatchObject({ refused: 'credential_unavailable' });
    expect(state.actions).toEqual([]);
  });
});

describe('untrusted output', () => {
  it('a screenshot is marked untrusted and still reaches the vision loop shape', async () => {
    const { opts } = screen();
    const out = await computer(opts).invoke(ctx, call({ action: 'screenshot' }));
    const body = JSON.parse(out.content) as Record<string, unknown>;
    expect(body).toMatchObject({ type: 'image', base64: 'iVBORw0KGgo=', mimeType: 'image/png', untrusted: { source: 'screen', url: 'https://app.example.com/form' } });
    expect(out.metadata).toMatchObject({ untrusted: true });
  });
});

describe('a plain weaveAgent uses the tools without the live-agents mesh', () => {
  it('runs a screenshot then a click through weaveAgent, with the native tool definitions sent', async () => {
    const { opts, state } = screen();
    const requests: ModelRequest[] = [];
    let turn = 0;
    const model: Model = {
      info: { provider: 'test', modelId: 'test', capabilities: new Set() },
      capabilities: new Set(),
      hasCapability: () => true,
      async generate(_c: unknown, req: ModelRequest) {
        requests.push(req);
        turn++;
        const toolCalls =
          turn === 1 ? [{ id: 't1', name: 'computer', arguments: JSON.stringify({ action: 'screenshot' }) }]
          : turn === 2 ? [{ id: 't2', name: 'computer', arguments: JSON.stringify({ action: 'left_click', coordinate: [5, 6] }) }]
          : [];
        return { id: `r${turn}`, content: toolCalls.length ? '' : 'Clicked.', toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'test' };
      },
    } as unknown as Model;
    const agent = weaveAgent({
      name: 'skill-agent',
      model: wrapModelForCua(model, { tools: ['computer'] }),
      tools: createCuaToolRegistry({ ...opts, tools: ['computer'] }),
      maxSteps: 5,
      visionLoop: true,
    });
    const result = await agent.run(ctx, { messages: [{ role: 'user', content: 'click it' }] });
    expect(result.output).toBe('Clicked.');
    expect(state.actions).toEqual([{ action: 'left_click', params: { x: 5, y: 6 } }]);
    const sent = requests[0]!.metadata?.['computerUseTools'] as Array<{ name: string }>;
    expect(sent.map((t) => t.name)).toEqual(['computer']);
  });
});
