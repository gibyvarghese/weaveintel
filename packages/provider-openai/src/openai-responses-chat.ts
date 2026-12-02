/**
 * @weaveintel/provider-openai — a chat `Model` over the OpenAI Responses API.
 *
 * In plain words: the same `generate` / `stream` contract as the Chat Completions model, but sent to `/responses`,
 * which is where OpenAI reasoning models keep their reasoning between tool steps. It runs stateless
 * (`store: false`) and asks for `include: ['reasoning.encrypted_content']`, so each reasoning item comes back as
 * an opaque encrypted blob. Those become `ReasoningPart`s (`kind: 'encrypted'`, `ref` = the item id, `text` = the
 * readable summary when one was asked for), tagged `openai` and the model id. On the next request they go back as
 * `reasoning` input items, in front of the assistant's text and function calls, exactly as returned. Parts from
 * another provider or another model are dropped.
 *
 * Typed reasoning maps to `reasoning: { effort, summary }`, `parallelToolCalls` to `parallel_tool_calls`.
 */
import { readStrictAnswer, toStrictSchema } from './openai-strict.js';
import type {
  ContentPart,
  ExecutionContext,
  Message,
  Model,
  ModelInfo,
  ModelRequest,
  ModelResponse,
  ModelStream,
  ReasoningPart,
  StreamChunk,
  ToolCall,
} from '@weaveintel/core';
import {
  Capabilities,
  WeaveIntelError,
  deadlineSignal,
  normalizeError,
  replayableReasoning,
  unsupportedPart,
  weaveCapabilities,
} from '@weaveintel/core';
import {
  type OpenAIProviderOptions,
  DEFAULT_BASE_URL,
  makeHeaders,
  openaiRequest,
  openaiStreamRequest,
  resolveApiKey,
} from './shared.js';
import { chatReasoningEffort, determineCapabilities, openaiCapabilityProfile, resolveOpenAIModelMetadata } from './openai-models.js';

const PROVIDER = 'openai';
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const mimeOf = (m: string | undefined, fallback: string): string => (m ?? fallback).split(';')[0]!.trim().toLowerCase();

function inputPart(part: ContentPart, modelId: string, caps: ReadonlySet<string>): Record<string, unknown> {
  const who = { provider: PROVIDER, modelId };
  const image = (p: { url?: string; base64?: string; mimeType?: string }): Record<string, unknown> => {
    if (!caps.has(Capabilities.Vision)) throw unsupportedPart(part, who);
    if (p.base64) {
      const mime = mimeOf(p.mimeType, 'image/png');
      if (!IMAGE_TYPES.has(mime)) throw unsupportedPart(part, { ...who, reason: `images of type ${mime} are not accepted` });
      return { type: 'input_image', image_url: `data:${mime};base64,${p.base64}` };
    }
    if (p.url) return { type: 'input_image', image_url: p.url };
    throw new WeaveIntelError({ code: 'INVALID_INPUT', message: 'An image part has neither content nor a link.', provider: PROVIDER });
  };
  switch (part.type) {
    case 'text':
      return { type: 'input_text', text: part.text };
    case 'image':
      return image(part);
    case 'file': {
      const mime = mimeOf(part.mimeType, 'application/octet-stream');
      if (mime.startsWith('image/')) return image(part);
      if (mime === 'application/pdf' && caps.has(Capabilities.PdfInput) && part.base64) {
        return { type: 'input_file', filename: 'document.pdf', file_data: `data:application/pdf;base64,${part.base64}` };
      }
      throw unsupportedPart(part, who);
    }
    default:
      throw unsupportedPart(part, who);
  }
}

/** The Responses `input` items for a conversation, with replayable reasoning in front of each assistant turn. */
export function buildResponsesInput(
  messages: readonly Message[],
  modelId: string,
  opts: { readonly capabilities?: ReadonlySet<string>; readonly reasoningReplay?: 'signed' | 'drop' | 'none' } = {},
): { instructions?: string; input: Record<string, unknown>[] } {
  const caps = opts.capabilities ?? new Set(determineCapabilities(modelId));
  const replay = opts.reasoningReplay ?? openaiCapabilityProfile(modelId, 'responses').agentic?.reasoningReplay ?? 'none';
  const system: string[] = [];
  const input: Record<string, unknown>[] = [];
  const text = (c: Message['content']): string => (typeof c === 'string' ? c : c.filter((p) => p.type === 'text').map((p) => (p as { text: string }).text).join('\n'));

  for (const msg of messages) {
    if (msg.role === 'system') { system.push(text(msg.content)); continue; }
    if (msg.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: msg.toolCallId ?? '', output: text(msg.content) });
      continue;
    }
    if (msg.role === 'assistant') {
      for (const p of replayableReasoning(msg.reasoning, PROVIDER, modelId, replay)) {
        if (p.kind !== 'encrypted' || !p.data) continue;
        input.push({
          type: 'reasoning',
          ...(p.ref ? { id: p.ref } : {}),
          encrypted_content: p.data,
          summary: p.text ? [{ type: 'summary_text', text: p.text }] : [],
        });
      }
      const said = text(msg.content);
      if (said) input.push({ role: 'assistant', content: said });
      for (const tc of msg.toolCalls ?? []) {
        input.push({ type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.arguments });
      }
      continue;
    }
    input.push({
      role: 'user',
      content: typeof msg.content === 'string' ? msg.content : msg.content.map((p) => inputPart(p, modelId, caps)),
    });
  }
  return { ...(system.length ? { instructions: system.join('\n\n') } : {}), input };
}

function buildBody(modelId: string, request: ModelRequest, caps: ReadonlySet<string>): Record<string, unknown> {
  const row = resolveOpenAIModelMetadata(modelId);
  const { instructions, input } = buildResponsesInput(request.messages, modelId, { capabilities: caps });
  const body: Record<string, unknown> = { model: modelId, input, store: false };
  if (instructions) body['instructions'] = instructions;
  if (request.tools?.length) {
    body['tools'] = request.tools.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
    if (request.parallelToolCalls !== undefined) body['parallel_tool_calls'] = request.parallelToolCalls;
  }
  if (request.toolChoice) {
    body['tool_choice'] = typeof request.toolChoice === 'string' ? request.toolChoice : { type: 'function', name: request.toolChoice.name };
  }
  if (request.maxTokens != null) body['max_output_tokens'] = request.maxTokens;
  if (request.temperature != null) body['temperature'] = request.temperature;
  if (request.topP != null) body['top_p'] = request.topP;
  if (request.responseFormat) {
    body['text'] = request.responseFormat.type === 'json_schema'
      ? { format: { type: 'json_schema', name: request.responseFormat.name ?? 'response', schema: request.responseFormat.strict === true ? toStrictSchema(request.responseFormat.schema) : request.responseFormat.schema, strict: request.responseFormat.strict } }
      : { format: { type: request.responseFormat.type } };
  }
  const legacy = (request.metadata as Record<string, unknown> | undefined)?.['reasoningEffort'];
  const effort = typeof legacy === 'string' && legacy ? legacy : chatReasoningEffort(row, request.reasoning);
  if (row.reasoning) {
    // Encrypted reasoning items are what let a stateless tool loop keep its reasoning.
    body['include'] = ['reasoning.encrypted_content'];
    if (effort || request.reasoning?.summary) {
      body['reasoning'] = { ...(effort ? { effort } : {}), ...(request.reasoning?.summary ? { summary: 'auto' } : {}) };
    }
  }
  return body;
}

/** A returned `reasoning` output item as an encrypted part. */
export function reasoningItemToPart(item: Record<string, unknown>, modelId: string): ReasoningPart | undefined {
  if (item['type'] !== 'reasoning') return undefined;
  const summary = ((item['summary'] as Array<Record<string, unknown>> | undefined) ?? []).map((s) => String(s['text'] ?? '')).filter(Boolean).join('\n');
  const data = item['encrypted_content'];
  return {
    provider: PROVIDER,
    model: modelId,
    kind: 'encrypted',
    ...(typeof data === 'string' ? { data } : {}),
    ...(item['id'] ? { ref: String(item['id']) } : {}),
    ...(summary ? { text: summary } : {}),
  };
}

function usageOf(u: Record<string, unknown> | undefined): ModelResponse['usage'] {
  return {
    promptTokens: Number(u?.['input_tokens'] ?? 0),
    completionTokens: Number(u?.['output_tokens'] ?? 0),
    totalTokens: Number(u?.['total_tokens'] ?? 0),
    cacheReadTokens: Number((u?.['input_tokens_details'] as Record<string, unknown> | undefined)?.['cached_tokens'] ?? 0),
  };
}

export function parseResponsesOutput(raw: Record<string, unknown>, modelId: string): ModelResponse {
  let content = '';
  const toolCalls: ToolCall[] = [];
  const reasoningParts: ReasoningPart[] = [];
  for (const item of (raw['output'] as Array<Record<string, unknown>> | undefined) ?? []) {
    const part = reasoningItemToPart(item, modelId);
    if (part) { reasoningParts.push(part); continue; }
    if (item['type'] === 'message') {
      for (const c of (item['content'] as Array<Record<string, unknown>> | undefined) ?? []) {
        if (c['type'] === 'output_text') content += String(c['text'] ?? '');
      }
    } else if (item['type'] === 'function_call') {
      toolCalls.push({ id: String(item['call_id'] ?? item['id']), name: String(item['name']), arguments: String(item['arguments'] ?? '{}') });
    }
  }
  const incomplete = raw['status'] === 'incomplete';
  const reasoning = reasoningParts.map((p) => p.text).filter(Boolean).join('\n');
  return {
    id: String(raw['id'] ?? ''),
    content,
    ...(toolCalls.length ? { toolCalls } : {}),
    finishReason: toolCalls.length ? 'tool_calls' : incomplete ? 'length' : 'stop',
    usage: usageOf(raw['usage'] as Record<string, unknown> | undefined),
    model: String(raw['model'] ?? modelId),
    ...(reasoning ? { reasoning } : {}),
    ...(reasoningParts.length ? { reasoningParts } : {}),
  };
}

/** A chat model over `/responses` that keeps reasoning between tool steps. */
export function weaveOpenAIResponsesChatModel(modelId: string, providerOptions?: OpenAIProviderOptions): Model {
  const opts = providerOptions ?? {};
  const apiKey = resolveApiKey(opts);
  const baseUrl = opts.baseUrl ?? DEFAULT_BASE_URL;
  const headers = makeHeaders(opts, apiKey);
  const caps = weaveCapabilities(...determineCapabilities(modelId));
  const capSet = new Set<string>(caps.capabilities);
  const info: ModelInfo = {
    provider: PROVIDER,
    modelId,
    capabilities: caps.capabilities,
    maxContextTokens: resolveOpenAIModelMetadata(modelId).maxContextTokens,
  };

  return {
    info,
    ...caps,

    async generate(ctx: ExecutionContext, request: ModelRequest): Promise<ModelResponse> {
      const body = buildBody(modelId, request, capSet);
      try {
        const raw = (await openaiRequest(baseUrl, '/responses', body, headers, deadlineSignal(ctx))) as Record<string, unknown>;
        const res = parseResponsesOutput(raw, modelId);
        // A strict answer is read back as the caller's schema meant it (optional fields absent, not null).
        return request.responseFormat?.type === 'json_schema' && request.responseFormat.strict === true
          ? { ...res, content: readStrictAnswer(res.content, request.responseFormat.schema) }
          : res;
      } catch (err) {
        throw normalizeError(err, PROVIDER);
      }
    },

    stream(ctx: ExecutionContext, request: ModelRequest): ModelStream {
      const body = { ...buildBody(modelId, request, capSet), stream: true };
      const signal = deadlineSignal(ctx);
      return (async function* (): AsyncIterable<StreamChunk> {
        for await (const chunk of openaiStreamRequest(baseUrl, '/responses', body, headers, signal)) {
          const c = chunk as Record<string, unknown>;
          switch (String(c['type'] ?? '')) {
            case 'response.output_text.delta':
              yield { type: 'text', text: String(c['delta'] ?? '') };
              break;
            case 'response.reasoning_summary_text.delta':
              yield { type: 'reasoning', reasoning: String(c['delta'] ?? '') };
              break;
            case 'response.output_item.added': {
              const item = c['item'] as Record<string, unknown> | undefined;
              if (item?.['type'] === 'function_call') {
                yield { type: 'tool_call', toolCall: { id: String(item['call_id'] ?? item['id']), name: String(item['name']), arguments: '' } };
              }
              break;
            }
            case 'response.function_call_arguments.delta':
              yield { type: 'tool_call', toolCall: { arguments: String(c['delta'] ?? '') } };
              break;
            case 'response.output_item.done': {
              const part = reasoningItemToPart((c['item'] as Record<string, unknown>) ?? {}, modelId);
              if (part) yield { type: 'reasoning', reasoningPart: part };
              break;
            }
            case 'response.completed': {
              const resp = c['response'] as Record<string, unknown> | undefined;
              yield { type: 'usage', usage: usageOf(resp?.['usage'] as Record<string, unknown> | undefined) };
              yield { type: 'done' };
              break;
            }
          }
        }
      })();
    },
  };
}
