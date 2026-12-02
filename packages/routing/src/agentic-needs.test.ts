// SPDX-License-Identifier: MIT
// Agent minimums from model profiles: the rule router, the smart router and the seed flags. No names consulted.
import { describe, expect, it } from 'vitest';
import type { ModelCapabilityProfile } from '@weaveintel/core';
import { textOnlyProfile } from '@weaveintel/core';
import { agenticShortfall, meetsAgenticNeeds, mergeAgenticNeeds } from './agentic-needs.js';
import { createRuleRouter, type RouteTarget } from './rule-router.js';
import { SmartModelRouter } from './router.js';
import { getModelCapabilityFlags, getModelContextWindowK } from './model-capability-flags.js';

const strong: ModelCapabilityProfile = textOnlyProfile({ toolUse: true, structuredOutput: true, contextTokens: 1_000_000, agentic: { toolCalling: 'native', parallelToolCalls: true, structured: 'json_schema', reasoningControl: 'adaptive', reasoningReplay: 'signed', toolBudget: 40, agentGrade: 0.9, serverTools: ['computer_use'] } });
const prompted: ModelCapabilityProfile = textOnlyProfile({ agentic: { toolCalling: 'prompted', structured: 'json_object', reasoningControl: 'none', reasoningReplay: 'none', toolBudget: 6 } });

describe('agenticShortfall', () => {
  it('names what a model lacks, and treats a model with no agent profile as the weakest', () => {
    expect(agenticShortfall(strong, { toolCalling: 'native', reasoning: true, structured: 'json_schema', minToolBudget: 20 })).toEqual([]);
    expect(agenticShortfall(prompted, { toolCalling: 'native', reasoning: true, structured: 'json_object', minToolBudget: 20 })).toEqual(['native tool calling', 'thinking on request', '20 tools at once']);
    expect(agenticShortfall(undefined, { toolCalling: 'prompted' })).toEqual([]);
    expect(agenticShortfall(undefined, { structured: 'json_object', minAgentGrade: 0.5 })).toEqual(['JSON answers', 'an agent grade of 0.5']);
    expect(meetsAgenticNeeds(prompted, undefined)).toBe(true);
  });
  it('combines needs: the stricter of each', () => {
    expect(mergeAgenticNeeds({ toolCalling: 'prompted', minToolBudget: 5 }, { toolCalling: 'native', reasoning: true, minToolBudget: 3 })).toEqual({ toolCalling: 'native', reasoning: true, minToolBudget: 5 });
  });
});

describe('the rule router filters by agent needs', () => {
  const t = (key: string, profile?: ModelCapabilityProfile): RouteTarget => ({ key, providerId: 'p', modelId: key, kind: 'chat', enabled: true, ...(profile ? { profile } : {}) });
  const targets = [t('open-small', prompted), t('unknown'), t('big', strong)];
  const rules = [{ key: 'agent', purpose: 'agent', needs: { agentic: { toolCalling: 'native' as const } }, steps: targets.map((x, i) => ({ targetKey: x.key, order: i })) }];
  it('skips models that do not meet the rule, with a reason', () => {
    const plan = createRuleRouter({ targets, rules }).plan({ purpose: 'agent' });
    expect(plan.chosen).toBe('big');
    expect(plan.candidates.map((c) => c.dropped)).toEqual(['agentic_shortfall', 'agentic_shortfall', undefined]);
    expect(plan.candidates[1]!.detail).toMatch(/no agent profile/);
    expect(plan.explanation).toMatch(/does not offer native tool calling/);
  });
  it('adds the request needs to the rule', () => {
    const plan = createRuleRouter({ targets, rules: [{ ...rules[0]!, needs: {} }] }).plan({ purpose: 'agent', needs: { agentic: { reasoning: true } } });
    expect(plan.chosen).toBe('big');
    const loose = createRuleRouter({ targets, rules: [{ ...rules[0]!, needs: {} }] }).plan({ purpose: 'agent' });
    expect(loose.chosen).toBe('open-small');
  });
});

describe('the smart router filters by agent needs', () => {
  const candidates = [{ modelId: 'a', providerId: 'p' }, { modelId: 'b', providerId: 'p' }];
  const profiles = new Map([['p:a', prompted], ['p:b', strong]]);
  const policy = { id: 'x', name: 'x', strategy: 'balanced' as const, enabled: true };
  it('keeps only candidates whose profile meets them', async () => {
    const router = new SmartModelRouter({ candidates, profiles });
    expect((await router.route({ prompt: 'hi', agentic: { toolCalling: 'native' } }, policy)).modelId).toBe('b');
  });
  it('never falls back to a model that does not meet them', async () => {
    const router = new SmartModelRouter({ candidates: [candidates[0]!], profiles });
    await expect(router.route({ prompt: 'hi', agentic: { reasoning: true } }, { ...policy, fallbackModelId: 'a', fallbackProviderId: 'p' })).rejects.toThrow(/agent needs/);
  });
});

describe('seed flags give way to profile data', () => {
  it('reads every flag the profile answers from the profile, not the name', () => {
    // A name on the seed thinking list, with a profile that says it cannot be asked to think.
    expect(getModelCapabilityFlags('o3').supports_thinking).toBe(1);
    expect(getModelCapabilityFlags('o3', prompted).supports_thinking).toBe(0);
    // A name the seed knows nothing about, with a strong profile.
    expect(getModelCapabilityFlags('my-new-model', strong)).toMatchObject({ supports_thinking: 1, supports_json_mode: 1, supports_computer_use: 1, supports_long_context: 1, supports_vision: 0 });
    expect(getModelContextWindowK('my-new-model', strong)).toBe(1000);
    expect(getModelContextWindowK('my-new-model')).toBeNull();
  });
});
