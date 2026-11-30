/**
 * The probe's agent cases, against deterministic stand-ins: what each case measures, and that a provider whose
 * signed reasoning is not handed back fails the two-step case. Also the streaming `<think>` filter.
 */
import { describe, expect, it } from 'vitest';
import { createCapabilitySet } from './capabilities.js';
import { createExecutionContext } from './context.js';
import { probeModelProfile, PROBE_TOOL_VALUE } from './conformance-probe.js';
import { createThinkTagFilter } from './model-profile.js';
import type { Model, ModelRequest, ModelResponse } from './models.js';

const ctx = createExecutionContext({ tenantId: 't1' });
const base = { id: 'r', finishReason: 'stop' as const, usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 }, model: 'm' };

/** A stand-in agent: `signs` returns signed reasoning and rejects a second step that does not hand it back. */
function agent(opts: { parallel: boolean; forced: boolean; signs: boolean; native?: boolean }): Model {
  return {
    info: { provider: 'stand-in', modelId: 'm', capabilities: new Set() },
    ...createCapabilitySet(),
    async generate(_ctx, req: ModelRequest): Promise<ModelResponse> {
      if (!req.tools?.length) return { ...base, content: req.responseFormat ? '{"answer":5}' : 'PONG' };
      if (opts.native === false) return { ...base, content: 'I would call a tool.' };
      const last = req.messages[req.messages.length - 1]!;
      if (last.role === 'tool') {
        const assistant = req.messages.find((m) => m.role === 'assistant');
        if (opts.signs && !(assistant?.reasoning ?? []).some((p) => p.kind === 'signed' && p.signature === 'S')) {
          throw Object.assign(new Error('thinking block missing'), { code: 'INVALID_INPUT' });
        }
        return { ...base, content: `The value is ${String(last.content)}.` };
      }
      const user = String(req.messages[0]!.content);
      if (req.toolChoice === 'required' && !opts.forced) return { ...base, content: 'Hello.' };
      if (/probe_alpha/.test(user)) {
        const calls = [{ id: 'a', name: 'probe_alpha', arguments: '{}' }, ...(opts.parallel ? [{ id: 'b', name: 'probe_beta', arguments: '{}' }] : [])];
        return { ...base, content: '', finishReason: 'tool_calls', toolCalls: calls };
      }
      return {
        ...base, content: '', finishReason: 'tool_calls', toolCalls: [{ id: 'c1', name: 'probe_value', arguments: '{}' }],
        ...(opts.signs && req.reasoning ? { reasoningParts: [{ provider: 'stand-in', kind: 'signed' as const, text: 't', signature: 'S' }] } : {}),
      };
    },
  };
}

describe('conformance probe agent cases', () => {
  it('measures native, forced and parallel tool calls and signed reasoning replay', async () => {
    const res = await probeModelProfile(ctx, { chat: agent({ parallel: true, forced: true, signs: true }), declaredAgentic: { reasoningControl: 'adaptive', toolBudget: 40 } });
    expect(res.profile.agentic).toMatchObject({
      toolCalling: 'native', forcedToolChoice: true, parallelToolCalls: true, structured: 'json_schema',
      reasoningReplay: 'signed', reasoningControl: 'adaptive', toolBudget: 40,
    });
    expect(res.evidence.filter((e) => e.feature.startsWith('agent:')).map((e) => [e.feature, e.ok])).toEqual([
      ['agent:native_tools', true], ['agent:forced_tool', true], ['agent:parallel_tools', true], ['agent:reasoning_replay', true],
    ]);
    expect(res.evidence.find((e) => e.feature === 'agent:reasoning_replay')?.note).toMatch(/1 reasoning part/);
    expect(PROBE_TOOL_VALUE).toMatch(/^\d+$/);
  });

  it('records what fails, and no replay for a model that returns no reasoning', async () => {
    const res = await probeModelProfile(ctx, { chat: agent({ parallel: false, forced: false, signs: false }) });
    expect(res.profile.agentic).toMatchObject({ toolCalling: 'native', forcedToolChoice: false, parallelToolCalls: false, reasoningReplay: 'none' });
  });

  it('falls back to a prompted protocol when no native tool call comes back', async () => {
    const res = await probeModelProfile(ctx, { chat: agent({ parallel: true, forced: true, signs: false, native: false }) });
    expect(res.profile.agentic).toMatchObject({ toolCalling: 'prompted', forcedToolChoice: false, parallelToolCalls: false });
    expect(res.evidence.some((e) => e.feature === 'agent:forced_tool')).toBe(false);
  });

  it('can be skipped', async () => {
    const res = await probeModelProfile(ctx, { chat: agent({ parallel: true, forced: true, signs: true }), skipAgentic: true });
    expect(res.profile.agentic).toBeUndefined();
  });
});

describe('streaming think-tag filter', () => {
  it('splits tags cut across pieces and drops the blank after the close', () => {
    const f = createThinkTagFilter();
    const pieces = ['Hi <th', 'ink>plan ', 'it</thi', 'nk>\n\nAnswer', ' done'];
    let text = '';
    let thinking = '';
    for (const p of pieces) { const o = f.push(p); text += o.text; thinking += o.thinking; }
    const end = f.flush();
    expect(text + end.text).toBe('Hi Answer done');
    expect(thinking + end.thinking).toBe('plan it');
  });

  it('starts inside a block when the template opened it', () => {
    const f = createThinkTagFilter({ startInThink: true });
    const a = f.push('reasoning</think>answer');
    expect(a).toEqual({ text: 'answer', thinking: 'reasoning' });
  });
});
