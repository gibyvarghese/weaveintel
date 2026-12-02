/**
 * @weaveintel/provider-anthropic — typed reasoning on the Anthropic wire.
 *
 * In plain words:
 * - `request.reasoning` (off / auto / on, with an effort or a token budget) becomes Anthropic's `thinking` and
 *   `output_config.effort`, following the model row's thinking style. A raw `metadata.thinking` still wins, so
 *   older callers keep working.
 * - Thinking blocks the API returns become `ReasoningPart`s tagged `anthropic` and the model id: a `thinking`
 *   block is a `signed` part (text plus signature), a `redacted_thinking` block is a `redacted` part (data only).
 * - On the next request those parts go back on the assistant turn, unchanged and FIRST in its content (before
 *   text and `tool_use`), which is what the API needs to continue a tool loop with thinking on. Parts from another
 *   provider or another model are dropped.
 * - `parallelToolCalls: false` becomes `tool_choice.disable_parallel_tool_use`.
 */
import type { ModelRequest, ReasoningPart } from '@weaveintel/core';
import type { AnthropicContentBlock } from './anthropic-types.js';
import type { AnthropicModelMetadata } from './anthropic-models.js';

export const ANTHROPIC_PROVIDER = 'anthropic';

/** Token budgets used for an effort level on models that only take a budget. */
const EFFORT_BUDGET = { low: 2_048, medium: 8_192, high: 16_384 } as const;
const MIN_BUDGET = 1_024;

/**
 * Put the request's reasoning onto the body. `metadata.thinking` (the older path) is used unchanged when present.
 * A model with no thinking row ignores the request.
 */
export function applyReasoning(
  body: Record<string, unknown>,
  request: ModelRequest,
  legacyThinking: unknown,
  row: AnthropicModelMetadata,
): void {
  if (legacyThinking) {
    body['thinking'] = legacyThinking;
    return;
  }
  const r = request.reasoning;
  const style = row.thinking;
  if (!r || !style) return;
  const display = r.summary ? { display: 'summarized' } : {};

  if (r.mode === 'off') {
    if (style.off === 'disabled') body['thinking'] = { type: 'disabled' };
    else if (style.off === 'between_tools') body['thinking'] = { type: 'between_tools' };
    else if (style.effort) setEffort(body, 'low'); // always-on: the least thinking the model allows
    return;
  }

  if (style.on === 'adaptive') {
    body['thinking'] = { type: 'adaptive', ...display };
    if (r.effort && style.effort) setEffort(body, r.effort);
    return;
  }

  // Budget-only models: `auto` cannot be expressed, so it means no explicit thinking.
  if (r.mode === 'auto' && r.budgetTokens === undefined && r.effort === undefined) return;
  const budget = Math.max(MIN_BUDGET, r.budgetTokens ?? EFFORT_BUDGET[r.effort ?? 'medium']);
  // The API needs budget_tokens < max_tokens; raise max_tokens rather than fail.
  const max = Number(body['max_tokens'] ?? 0);
  if (max <= budget) body['max_tokens'] = budget + 1_024;
  body['thinking'] = { type: 'enabled', budget_tokens: budget, ...display };
  if (r.effort && style.effort) setEffort(body, r.effort);
}

function setEffort(body: Record<string, unknown>, effort: string): void {
  const oc = (body['output_config'] as Record<string, unknown> | undefined) ?? {};
  body['output_config'] = { ...oc, effort };
}

/** `parallelToolCalls: false` → `disable_parallel_tool_use: true` on the tool choice (only when tools are sent). */
export function applyParallelToolCalls(body: Record<string, unknown>, request: ModelRequest): void {
  if (request.parallelToolCalls !== false || !body['tools']) return;
  const tc = (body['tool_choice'] as Record<string, unknown> | undefined) ?? { type: 'auto' };
  if (tc['type'] === 'none') return;
  body['tool_choice'] = { ...tc, disable_parallel_tool_use: true };
}

/** The Anthropic blocks for parts that may be replayed (signed thinking and redacted thinking only). */
export function reasoningToBlocks(parts: readonly ReasoningPart[]): AnthropicContentBlock[] {
  const out: AnthropicContentBlock[] = [];
  for (const p of parts) {
    if (p.kind === 'signed' && p.signature) out.push({ type: 'thinking', thinking: p.text ?? '', signature: p.signature });
    else if (p.kind === 'redacted' && p.data) out.push({ type: 'redacted_thinking', data: p.data });
  }
  return out;
}

/** A returned thinking or redacted-thinking block as a reasoning part, or undefined for any other block. */
export function blockToReasoningPart(block: Record<string, unknown>, model: string | undefined): ReasoningPart | undefined {
  const tag = model ? { provider: ANTHROPIC_PROVIDER, model } : { provider: ANTHROPIC_PROVIDER };
  if (block['type'] === 'thinking') {
    return { ...tag, kind: 'signed', text: String(block['thinking'] ?? ''), signature: String(block['signature'] ?? '') };
  }
  if (block['type'] === 'redacted_thinking') return { ...tag, kind: 'redacted', data: String(block['data'] ?? '') };
  return undefined;
}
