/**
 * @weaveintel/provider-anthropic — what each Claude model family can do, as data.
 *
 * In plain words: one row per model family, matched by a pattern on the model id. A row says what the model
 * reads (capabilities), how big its window is, how its thinking is switched on and off (`thinking`), and how it
 * behaves as an agent (`agentic`). The adapter reads the row; it never tests model names itself. A new model
 * family is a new row. The first matching row wins, so newer and narrower patterns come first.
 */
import type { AgenticProfile, CapabilityId } from '@weaveintel/core';
import { Capabilities } from '@weaveintel/core';

/** How a model's thinking is controlled on the wire. */
export interface AnthropicThinkingStyle {
  /** `adaptive`: `{type:'adaptive'}` (the model decides how much); `budget`: `{type:'enabled', budget_tokens}` only. */
  readonly on: 'adaptive' | 'budget';
  /** How to turn it off: `disabled`, `between_tools` (thinks only between tool calls), or `cannot` (always on). */
  readonly off: 'disabled' | 'between_tools' | 'cannot';
  /** Takes `output_config.effort`. */
  readonly effort: boolean;
}

export interface AnthropicModelMetadata {
  pattern: RegExp;
  capabilities: CapabilityId[];
  contextWindow: number;
  maxOutputTokens: number;
  /** Absent: the model does not think. */
  thinking?: AnthropicThinkingStyle;
  /** How the model behaves as an agent. Absent: unknown (the weakest agent). */
  agentic?: AgenticProfile;
}

const FULL: CapabilityId[] = [
  Capabilities.Chat,
  Capabilities.Streaming,
  Capabilities.ToolCalling,
  Capabilities.Vision,
  Capabilities.PdfInput,
  Capabilities.DocumentInput,
  Capabilities.Multimodal,
  Capabilities.StructuredOutput,
  Capabilities.Reasoning,
];
const WITH_COMPUTER: CapabilityId[] = [...FULL, Capabilities.ComputerUse];

/** The agent part every Claude model shares; rows override what differs. */
function claudeAgent(over: Partial<AgenticProfile> & Pick<AgenticProfile, 'reasoningControl'>): AgenticProfile {
  return {
    toolCalling: 'native',
    parallelToolCalls: true,
    forcedToolChoice: true,
    toolBudget: 64,
    structured: 'json_schema',
    reasoningReplay: 'signed',
    promptCache: 'explicit',
    serverTools: ['web_search', 'code_execution'],
    ...over,
  };
}

export const ANTHROPIC_MODEL_METADATA: AnthropicModelMetadata[] = [
  {
    // Fable and Mythos: thinking always on, effort only; forced tool choice rejected.
    pattern: /(fable|mythos)/i,
    capabilities: WITH_COMPUTER,
    contextWindow: 1_048_576,
    maxOutputTokens: 128_000,
    thinking: { on: 'adaptive', off: 'cannot', effort: true },
    agentic: claudeAgent({ reasoningControl: 'always', forcedToolChoice: false, toolBudget: 128, serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    // Opus 5.5: thinking cannot be disabled; forced tool choice rejected.
    pattern: /opus-5-5/i,
    capabilities: WITH_COMPUTER,
    contextWindow: 1_048_576,
    maxOutputTokens: 128_000,
    thinking: { on: 'adaptive', off: 'cannot', effort: true },
    agentic: claudeAgent({ reasoningControl: 'always', forcedToolChoice: false, toolBudget: 128, serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    // Sonnet 5.5: off is `between_tools`; forced tool choice rejected.
    pattern: /sonnet-5-5/i,
    capabilities: WITH_COMPUTER,
    contextWindow: 1_048_576,
    maxOutputTokens: 128_000,
    thinking: { on: 'adaptive', off: 'between_tools', effort: true },
    agentic: claudeAgent({ reasoningControl: 'adaptive', forcedToolChoice: false, toolBudget: 96, serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    // Opus 5, Opus 4.7 / 4.8, Sonnet 5, Haiku 5.5: adaptive only (no budget), can be disabled.
    pattern: /(opus-5|opus-4-8|opus-4-7|sonnet-5|haiku-5)/i,
    capabilities: WITH_COMPUTER,
    contextWindow: 1_048_576,
    maxOutputTokens: 128_000,
    thinking: { on: 'adaptive', off: 'disabled', effort: true },
    agentic: claudeAgent({ reasoningControl: 'adaptive', toolBudget: 96, serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    pattern: /opus-4-6/i,
    capabilities: WITH_COMPUTER,
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    thinking: { on: 'adaptive', off: 'disabled', effort: true },
    agentic: claudeAgent({ reasoningControl: 'adaptive', serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    // Opus 4.5: budget thinking, takes effort.
    pattern: /opus-4-5/i,
    capabilities: WITH_COMPUTER,
    contextWindow: 200_000,
    maxOutputTokens: 128_000,
    thinking: { on: 'budget', off: 'disabled', effort: true },
    agentic: claudeAgent({ reasoningControl: 'budget', serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    pattern: /sonnet-4-6/i,
    capabilities: WITH_COMPUTER,
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    thinking: { on: 'adaptive', off: 'disabled', effort: true },
    agentic: claudeAgent({ reasoningControl: 'adaptive', serverTools: ['web_search', 'code_execution', 'computer_use'] }),
  },
  {
    pattern: /haiku-4-5/i,
    capabilities: FULL,
    contextWindow: 200_000,
    maxOutputTokens: 64_000,
    thinking: { on: 'budget', off: 'disabled', effort: false },
    agentic: claudeAgent({ reasoningControl: 'budget', toolBudget: 32 }),
  },
  {
    pattern: /(claude-4|claude-opus|claude-sonnet|claude-haiku|claude-3)/i,
    capabilities: FULL,
    contextWindow: 200_000,
    maxOutputTokens: 8_192,
    thinking: { on: 'budget', off: 'disabled', effort: false },
    agentic: claudeAgent({ reasoningControl: 'budget', toolBudget: 32, serverTools: [] }),
  },
];

export const ANTHROPIC_DEFAULT_METADATA: AnthropicModelMetadata = {
  pattern: /.*/,
  capabilities: [Capabilities.Chat, Capabilities.Streaming],
  contextWindow: 200_000,
  maxOutputTokens: 8_192,
};

export function resolveAnthropicModelMetadata(modelId: string): AnthropicModelMetadata {
  return ANTHROPIC_MODEL_METADATA.find(m => m.pattern.test(modelId)) ?? ANTHROPIC_DEFAULT_METADATA;
}

export function determineCapabilities(modelId: string): CapabilityId[] {
  return [...resolveAnthropicModelMetadata(modelId).capabilities];
}

export function getContextWindow(modelId: string): number {
  return resolveAnthropicModelMetadata(modelId).contextWindow;
}

export function getMaxOutputTokens(modelId: string): number {
  return resolveAnthropicModelMetadata(modelId).maxOutputTokens;
}
