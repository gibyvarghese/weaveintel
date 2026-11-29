// SPDX-License-Identifier: MIT
// chooseSkill on models of any strength: the selector call downgrades its JSON schema to what the model can do,
// reads loose answers, repairs once, and — given the model's profile — never guesses from an unreadable answer.
import { describe, expect, it } from 'vitest';
import type { ExecutionContext, Model, ModelRequest, ModelResponse } from '@weaveintel/core';
import { Capabilities } from '@weaveintel/core';
import { defineSkill } from '../types.js';
import { chooseSkill, skillSelectRequest, skillSelectorFromModel } from '../skill-choice.js';

const skills = [
  defineSkill({ id: 'k.printer', name: 'Printer help', summary: 'Set up and fix printers.', purpose: 'Set up and fix printers.', examples: [{ input: 'how do I set up my printer', output: '' }] }),
  defineSkill({ id: 'k.wifi', name: 'Wifi help', summary: 'Set up wifi and printers on the network.', purpose: 'Set up wifi and network printers.', examples: [{ input: 'how do I set up the wifi printer', output: '' }] }),
];

function model(answers: string[]): Model & { requests: ModelRequest[] } {
  const caps = new Set([Capabilities.Chat]);
  const requests: ModelRequest[] = [];
  let i = 0;
  return {
    requests, info: { provider: 'p', modelId: 'm', capabilities: caps }, capabilities: caps, hasCapability: (c) => caps.has(c),
    async generate(_c: ExecutionContext, req: ModelRequest): Promise<ModelResponse> {
      requests.push(req);
      return { id: 'r', model: 'm', content: answers[i++] ?? '', finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
  };
}

const prompted = { agentic: { toolCalling: 'prompted' as const, structured: 'prompted' as const, reasoningControl: 'none' as const, reasoningReplay: 'none' as const } };

describe('the selector request on any model', () => {
  const input = { message: 'm', history: [], skills, data: 'DATA' };
  it('asks for the JSON schema where the model supports one', () => {
    expect(skillSelectRequest(input, { agentic: { ...prompted.agentic, structured: 'json_schema' } }).responseFormat).toMatchObject({ type: 'json_schema', name: 'skill_select' });
  });
  it('asks a prompted model for a fenced block with the schema in the prompt', () => {
    const r = skillSelectRequest(input, prompted);
    expect(r.responseFormat).toBeUndefined();
    expect(String(r.messages[0]!.content)).toMatch(/```json[\s\S]*"choice"/);
  });
});

describe('chooseSkill with a weak selector model', () => {
  it('reads a fenced answer in a sentence', async () => {
    const m = model(['Sure!\n```json\n{"choice":"skill","skill":"k.printer","reason":"printer"}\n```']);
    const r = await chooseSkill({ message: 'how do I set up my printer', skills, select: skillSelectorFromModel(m, { profile: prompted }), profile: prompted });
    expect(r.choice).toMatchObject({ kind: 'skill', skillId: 'k.printer' });
    expect(m.requests).toHaveLength(1);
  });

  it('repairs once, then asks between the code-ranked top two rather than guess', async () => {
    const m = model(['I think the printer one', 'printer, probably']);
    const r = await chooseSkill({ message: 'how do I set up my printer', skills, select: skillSelectorFromModel(m, { profile: prompted }), profile: prompted });
    expect(m.requests).toHaveLength(2);
    expect(r.choice).toMatchObject({ kind: 'clarify', options: ['k.printer', 'k.wifi'] });
    expect(r.trace.decidedBy).toBe('fallback');
  });

  it('a repaired answer is used', async () => {
    const m = model(['printer', '{"choice":"skill","skill":"k.wifi","reason":"network"}']);
    const r = await chooseSkill({ message: 'how do I set up the wifi printer', skills, select: skillSelectorFromModel(m, { profile: prompted }), profile: prompted });
    expect(r.choice).toMatchObject({ kind: 'skill', skillId: 'k.wifi' });
  });

  it('without a profile, the old lexical fallback still applies', async () => {
    const r = await chooseSkill({ message: 'how do I set up my printer', skills, select: async () => 'nonsense' });
    expect(r.choice).toMatchObject({ kind: 'skill', skillId: 'k.printer', confidence: 'low' });
  });
});
