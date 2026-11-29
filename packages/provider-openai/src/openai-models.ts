/**
 * @weaveintel/provider-openai — what each OpenAI model family can do, as data.
 *
 * In plain words: one row per model family, matched by a pattern on the model id. A row says what the model reads,
 * its window, how its reasoning is controlled (`reasoning`: whether it takes an effort level and what "off" is on
 * the wire), and how it behaves as an agent (`agentic`). Adapters read rows; they never test model names. The first
 * matching row wins, so narrower patterns come first.
 *
 * Reasoning replay depends on the API: Chat Completions returns no reasoning to send back (`none`), the Responses
 * API returns encrypted reasoning items that must go back unchanged (`signed`). `openaiCapabilityProfile` takes the
 * API so the profile says the right thing for the adapter in use.
 */
import type { AgenticProfile, CapabilityId, ModelCapabilityProfile, ReasoningRequest } from '@weaveintel/core';
import { Capabilities, profileFromCapabilities } from '@weaveintel/core';

export interface OpenAIReasoningStyle {
  /** The effort word that asks for the least reasoning (`none` on newer models, `minimal` on gpt-5, `low` otherwise). */
  readonly off: 'none' | 'minimal' | 'low';
}

export interface OpenAIModelMetadata {
  pattern: RegExp;
  capabilities: CapabilityId[];
  maxContextTokens: number;
  /** Absent: the model takes no `reasoning_effort`. */
  reasoning?: OpenAIReasoningStyle;
  /** The agent part, for Chat Completions. Absent: unknown (the weakest agent). */
  agentic?: AgenticProfile;
}

const VISION_FAMILY: CapabilityId[] = [
  Capabilities.Chat,
  Capabilities.Streaming,
  Capabilities.ToolCalling,
  Capabilities.StructuredOutput,
  Capabilities.Vision,
  Capabilities.Multimodal,
  Capabilities.PdfInput,
];

const agent = (over: Partial<AgenticProfile> = {}): AgenticProfile => ({
  toolCalling: 'native',
  parallelToolCalls: true,
  forcedToolChoice: true,
  toolBudget: 64,
  structured: 'json_schema',
  reasoningControl: 'none',
  reasoningReplay: 'none',
  promptCache: 'automatic',
  ...over,
});

export const OPENAI_MODEL_METADATA: OpenAIModelMetadata[] = [
  {
    // Audio-input chat models read audio, not images.
    pattern: /^gpt-4o(?:-mini)?-audio/i,
    capabilities: [Capabilities.Chat, Capabilities.Streaming, Capabilities.ToolCalling, Capabilities.AudioInput],
    maxContextTokens: 128_000,
    agentic: agent({ structured: 'json_object', toolBudget: 32 }),
  },
  {
    pattern: /^gpt-4o/i,
    capabilities: VISION_FAMILY,
    maxContextTokens: 128_000,
    agentic: agent({ toolBudget: 32 }),
  },
  {
    // gpt-5.1 and later: effort `none` turns reasoning off.
    pattern: /^gpt-5\.\d/i,
    capabilities: [...VISION_FAMILY, Capabilities.Reasoning],
    maxContextTokens: 400_000,
    reasoning: { off: 'none' },
    agentic: agent({ reasoningControl: 'effort', toolBudget: 128, serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    pattern: /^gpt-5/i,
    capabilities: [...VISION_FAMILY, Capabilities.Reasoning],
    maxContextTokens: 400_000,
    reasoning: { off: 'minimal' },
    agentic: agent({ reasoningControl: 'effort', toolBudget: 128, serverTools: ['web_search', 'code_execution'] }),
  },
  {
    pattern: /^gpt-4\.1/i,
    capabilities: VISION_FAMILY,
    maxContextTokens: 400_000,
    agentic: agent(),
  },
  {
    pattern: /^gpt-4(?:$|-)/i,
    capabilities: [Capabilities.Chat, Capabilities.Streaming, Capabilities.ToolCalling, Capabilities.StructuredOutput],
    maxContextTokens: 128_000,
    agentic: agent({ structured: 'json_object', toolBudget: 16 }),
  },
  {
    pattern: /^gpt-3\.5/i,
    capabilities: [Capabilities.Chat, Capabilities.Streaming, Capabilities.ToolCalling, Capabilities.StructuredOutput],
    maxContextTokens: 16_385,
    agentic: agent({ structured: 'json_object', toolBudget: 8, parallelToolCalls: false }),
  },
  {
    // o-series reasoners: reasoning always runs; effort tunes it. Tools as declared before (not claimed here).
    pattern: /^o[134](?:$|-)/i,
    capabilities: [Capabilities.Chat, Capabilities.Streaming, Capabilities.Reasoning],
    maxContextTokens: 128_000,
    reasoning: { off: 'low' },
    agentic: { toolCalling: 'prompted', structured: 'prompted', reasoningControl: 'always', reasoningReplay: 'none' },
  },
];

export const OPENAI_DEFAULT_METADATA: OpenAIModelMetadata = {
  // Unknown model variants fail conservatively on capability claims.
  pattern: /.*/,
  capabilities: [Capabilities.Chat, Capabilities.Streaming],
  maxContextTokens: 16_385,
};

export function resolveOpenAIModelMetadata(modelId: string): OpenAIModelMetadata {
  return OPENAI_MODEL_METADATA.find((m) => m.pattern.test(modelId)) ?? OPENAI_DEFAULT_METADATA;
}

export function determineCapabilities(modelId: string): CapabilityId[] {
  return [...resolveOpenAIModelMetadata(modelId).capabilities];
}

/**
 * The `reasoning_effort` (Chat Completions) or `reasoning.effort` (Responses) word for a typed reasoning request,
 * or undefined to leave the provider default. A model with no reasoning row gets nothing.
 */
export function chatReasoningEffort(row: OpenAIModelMetadata, reasoning: ReasoningRequest | undefined): string | undefined {
  if (!reasoning || !row.reasoning) return undefined;
  if (reasoning.mode === 'off') return row.reasoning.off;
  if (reasoning.mode === 'auto') return reasoning.effort;
  return reasoning.effort ?? 'medium';
}

/** What an OpenAI model reads and does, as a capability profile, for the API the adapter uses. */
export function openaiCapabilityProfile(modelId: string, api: 'chat' | 'responses' = 'chat'): ModelCapabilityProfile {
  const row = resolveOpenAIModelMetadata(modelId);
  const profile = profileFromCapabilities(row.capabilities, { maxContextTokens: row.maxContextTokens }, { acceptsUrls: true });
  if (!row.agentic) return profile;
  const agentic: AgenticProfile = api === 'responses' && row.reasoning ? { ...row.agentic, reasoningReplay: 'signed' } : row.agentic;
  return { ...profile, agentic };
}
