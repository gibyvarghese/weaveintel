/**
 * @weaveintel/provider-anthropic — Anthropic Messages API adapter
 *
 * Full-featured chat model covering:
 * - Messages API (generate + stream)
 * - Tool use (function calling)
 * - Vision (image content blocks — base64 & URL)
 * - PDF support (document content blocks)
 * - Extended thinking (manual + adaptive)
 * - Prompt caching (cache_control on content blocks)
 * - Citations (document-based citations)
 * - Structured output (tool_use JSON schema trick)
 * - System messages (top-level, supports content blocks)
 *
 * Uses raw fetch — no vendor SDK dependency.
 */

import type {
  Model,
  ModelInfo,
  ModelRequest,
  ModelResponse,
  ModelStream,
  StreamChunk,
  ExecutionContext,
} from '@weaveintel/core';
import { weaveCapabilities, normalizeError, deadlineSignal } from '@weaveintel/core';
import { weaveRegisterModel } from '@weaveintel/core/models';

import type { AnthropicProviderOptions } from './shared.js';
import { learnRefusal, refusedSettings, sanitizeOutputSchema, stripRefused } from './anthropic-compat.js';
import {
  DEFAULT_BASE_URL,
  resolveApiKey,
  makeHeaders,
  anthropicRequest,
  anthropicStreamRequest,
} from './shared.js';
import type { AnthropicRequestOptions } from './anthropic-types.js';

import {
  buildAnthropicMessages,
  buildAnthropicTools,
  buildToolChoice,
  applySystemCacheControl,
  parseResponse,
  parseStreamEvent,
  createAnthropicStreamState,
} from './anthropic-format.js';
import { applyParallelToolCalls, applyReasoning } from './anthropic-reasoning.js';
import {
  resolveAnthropicModelMetadata,
  determineCapabilities,
  getContextWindow,
  getMaxOutputTokens,
} from './anthropic-models.js';
import { COMPUTER_USE_BETA } from './anthropic-computer-use.js';

// Re-export provider options from shared
export type { AnthropicProviderOptions } from './shared.js';
export type { AnthropicContentBlock, AnthropicThinkingConfig, AnthropicRequestOptions } from './anthropic-types.js';

// ─── Main model factory ──────────────────────────────────────

/**
 * Creates an Anthropic chat model implementing the weaveIntel Model interface.
 *
 * Supports all Anthropic Messages API features:
 * - Chat completion with tool use
 * - Vision (images) & PDF documents
 * - Extended thinking (manual + adaptive)
 * - Prompt caching
 * - Citations
 * - Streaming
 *
 * Anthropic-specific options are passed via `ModelRequest.metadata`:
 * ```ts
 * const response = await model.generate(ctx, {
 *   messages: [{ role: 'user', content: 'Hello' }],
 *   maxTokens: 1024,
 *   metadata: {
 *     thinking: { type: 'adaptive' },
 *     citations: { enabled: true },
 *   },
 * });
 * ```
 */
export function weaveAnthropicModel(
  modelId: string,
  providerOptions?: AnthropicProviderOptions,
): Model {
  const opts = providerOptions ?? {};
  const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
  const caps = weaveCapabilities(...determineCapabilities(modelId));
  const row = resolveAnthropicModelMetadata(modelId);

  const info: ModelInfo = {
    provider: 'anthropic',
    modelId,
    capabilities: caps.capabilities,
    maxContextTokens: getContextWindow(modelId),
    maxOutputTokens: getMaxOutputTokens(modelId),
  };

  return {
    info,
    ...caps,

    async generate(ctx: ExecutionContext, request: ModelRequest): Promise<ModelResponse> {
      const apiKey = resolveApiKey(opts);
      const meta = (request.metadata ?? {}) as AnthropicRequestOptions;
      const cuaTools = meta.computerUseTools ?? [];
      const extraBeta = cuaTools.length > 0 ? [COMPUTER_USE_BETA] : [];
      const headers = makeHeaders(opts, apiKey, [...(meta.betaFeatures ?? []), ...extraBeta]);
      const { system, messages } = buildAnthropicMessages(request.messages, { modelId });

      const body: Record<string, unknown> = {
        model: modelId,
        messages,
        max_tokens: request.maxTokens ?? 4096,
      };

      // Provider-native prompt caching: place a cache_control breakpoint on the
      // system block so the stable prefix (tools + system) is cached. Honour the
      // explicit request.promptCache hint, or a metadata.cacheControl override.
      let systemPrompt = meta.systemPrompt ?? system;
      const genCacheTtl = request.promptCache?.ttl ?? (meta.cacheControl ? (meta.cacheControl.ttl === '1h' ? '1h' : '5m') : undefined);
      if (genCacheTtl) {
        systemPrompt = applySystemCacheControl(systemPrompt, genCacheTtl);
      }
      if (systemPrompt) body['system'] = systemPrompt;

      // Merge standard function-calling tools with CUA native tools
      const standardTools = buildAnthropicTools(request.tools) ?? [];
      const allTools = [...standardTools, ...cuaTools];
      if (allTools.length > 0) body['tools'] = allTools;
      const tc = buildToolChoice(request.toolChoice);
      if (tc) body['tool_choice'] = tc;

      if (request.temperature != null) body['temperature'] = request.temperature;
      if (request.topP != null) body['top_p'] = request.topP;
      if (meta.topK != null) body['top_k'] = meta.topK;
      if (request.stop) body['stop_sequences'] = request.stop;

      if (meta.citations) body['citations'] = meta.citations;
      // Note: prompt caching is applied to the system content block above (the
      // only effective placement) — a top-level `cache_control` is ignored by
      // the Anthropic API and must not be set here.

      if (request.responseFormat) {
        if (request.responseFormat.type === 'json_schema') {
          body['output_config'] = {
            format: {
              type: 'json_schema',
              schema: sanitizeOutputSchema(request.responseFormat.schema),
            },
          };
        }
      }
      // Typed reasoning (or the older metadata.thinking) and the parallel-tool switch.
      applyReasoning(body, request, meta.thinking, row);
      applyParallelToolCalls(body, request);

      if (meta && (request.metadata as Record<string, unknown>)?.['userId']) {
        body['metadata'] = { user_id: (request.metadata as Record<string, unknown>)['userId'] };
      }

      const signal = deadlineSignal(ctx);

      stripRefused(body, refusedSettings(modelId));
      try {
        let raw: Record<string, unknown>;
        try {
          raw = (await anthropicRequest(baseUrl, '/v1/messages', body, headers, signal)) as Record<string, unknown>;
        } catch (err) {
          // A model that refuses a sampling setting or a forced tool: send once more without it, and remember.
          if (!learnRefusal(modelId, body, err)) throw err;
          raw = (await anthropicRequest(baseUrl, '/v1/messages', body, headers, signal)) as Record<string, unknown>;
        }
        return parseResponse(raw, modelId);
      } catch (err) {
        throw normalizeError(err, 'anthropic');
      }
    },

    stream(ctx: ExecutionContext, request: ModelRequest): ModelStream {
      const apiKey = resolveApiKey(opts);
      const meta = (request.metadata ?? {}) as AnthropicRequestOptions;
      const cuaToolsStream = meta.computerUseTools ?? [];
      const extraBetaStream = cuaToolsStream.length > 0 ? [COMPUTER_USE_BETA] : [];
      const headers = makeHeaders(opts, apiKey, [...(meta.betaFeatures ?? []), ...extraBetaStream]);
      const { system, messages } = buildAnthropicMessages(request.messages, { modelId });

      const body: Record<string, unknown> = {
        model: modelId,
        messages,
        max_tokens: request.maxTokens ?? 4096,
        stream: true,
      };

      let systemPrompt = meta.systemPrompt ?? system;
      const streamCacheTtl = request.promptCache?.ttl ?? (meta.cacheControl ? (meta.cacheControl.ttl === '1h' ? '1h' : '5m') : undefined);
      if (streamCacheTtl) {
        systemPrompt = applySystemCacheControl(systemPrompt, streamCacheTtl);
      }
      if (systemPrompt) body['system'] = systemPrompt;
      const standardToolsStream = buildAnthropicTools(request.tools) ?? [];
      const allToolsStream = [...standardToolsStream, ...cuaToolsStream];
      if (allToolsStream.length > 0) body['tools'] = allToolsStream;
      const tc = buildToolChoice(request.toolChoice);
      if (tc) body['tool_choice'] = tc;
      if (request.temperature != null) body['temperature'] = request.temperature;
      if (request.topP != null) body['top_p'] = request.topP;
      if (meta.topK != null) body['top_k'] = meta.topK;
      if (request.stop) body['stop_sequences'] = request.stop;
      if (meta.citations) body['citations'] = meta.citations;
      // Prompt caching applied to the system block above (effective placement).
      applyReasoning(body, request, meta.thinking, row);
      applyParallelToolCalls(body, request);

      const signal = deadlineSignal(ctx);

      stripRefused(body, refusedSettings(modelId));

      return (async function* (): AsyncIterable<StreamChunk> {
        const state = createAnthropicStreamState(modelId);
        let started = false;
        try {
          for await (const evt of anthropicStreamRequest(baseUrl, '/v1/messages', body, headers, signal)) {
            started = true;
            yield* parseStreamEvent(evt, state);
          }
        } catch (err) {
          // Refused before anything streamed: send once more without the refused setting, and remember.
          if (started || !learnRefusal(modelId, body, err)) throw err;
          for await (const evt of anthropicStreamRequest(baseUrl, '/v1/messages', body, headers, signal)) {
            yield* parseStreamEvent(evt, state);
          }
        }
      })();
    },
  };
}

// ─── Auto-register with model router ─────────────────────────

let providerOpts: AnthropicProviderOptions = {};

/** Configure global Anthropic provider options */
export function weaveAnthropicConfig(options: AnthropicProviderOptions): void {
  providerOpts = options;
}

weaveRegisterModel('anthropic', (modelId, options) =>
  weaveAnthropicModel(modelId, { ...providerOpts, ...(options as AnthropicProviderOptions) }),
);

/** Convenience alias */
export function weaveAnthropic(modelId: string, options?: AnthropicProviderOptions): Model {
  return weaveAnthropicModel(modelId, { ...providerOpts, ...options });
}
