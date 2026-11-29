/**
 * @weaveintel/core — Structured answers on any model
 *
 * Some models can be forced to answer in a JSON schema (`json_schema`), some only promise "some JSON"
 * (`json_object`), and some can only be asked nicely in the prompt (`prompted`). A caller that wants a typed answer
 * should not care which. This module:
 *
 *   - `structuredFallbackRequest` rewrites a request that asks for a JSON schema into what the model supports: left
 *     as it is for `json_schema`; JSON mode plus the schema written into the system prompt for `json_object`; no
 *     response format and a prompt that asks for one fenced JSON block for `prompted`;
 *   - `jsonFromText` reads the JSON out of an answer that may be wrapped in a code fence, in `<think>` tags or in
 *     a sentence ("Here you go: {...}");
 *   - `StructuredAnswerError` is the typed error a caller throws when the answer is still not valid after its one
 *     repair round-trip.
 *
 * Validation against the schema is the caller's (it already owns a validator); nothing here trusts the model.
 */

import { WeaveIntelError } from './errors.js';
import type { AgenticProfile } from './model-profile.js';
import { splitThinkTags } from './model-profile.js';
import type { JsonSchema, Message, ModelRequest } from './models.js';

/** The instruction added for a model that cannot be forced into a schema. */
export function structuredInstruction(schema: JsonSchema | undefined, mode: 'json_object' | 'prompted', name?: string): string {
  const head = mode === 'prompted'
    ? 'Answer with ONE JSON value only, inside a ```json code block, and nothing else.'
    : 'Answer with ONE JSON object only, and nothing else.';
  if (!schema) return head;
  return `${head}\nIt must match this JSON schema${name ? ` ("${name}")` : ''}:\n${JSON.stringify(schema)}`;
}

/** Add text to the request's system prompt (the first system message), or start one. */
export function withSystemText(messages: readonly Message[], text: string): Message[] {
  const out = [...messages];
  const i = out.findIndex((m) => m.role === 'system');
  if (i >= 0) {
    const m = out[i]!;
    const before = typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('\n');
    out[i] = { ...m, content: `${before}\n\n${text}` };
  } else {
    out.unshift({ role: 'system', content: text });
  }
  return out;
}

/**
 * The request a model with this `structured` support should get. A request that does not ask for a JSON schema,
 * or a model that supports one, is returned unchanged.
 */
export function structuredFallbackRequest(request: ModelRequest, structured: AgenticProfile['structured']): ModelRequest {
  const rf = request.responseFormat;
  if (!rf || structured === 'json_schema') return request;
  if (rf.type === 'json_object' && structured === 'json_object') return request;
  const mode = structured === 'json_object' ? 'json_object' : 'prompted';
  const { responseFormat: _drop, ...rest } = request;
  return {
    ...rest,
    ...(mode === 'json_object' ? { responseFormat: { type: 'json_object' as const } } : {}),
    messages: withSystemText(request.messages, structuredInstruction(rf.schema, mode, rf.name)),
  };
}

/** The first balanced `{...}` or `[...]` span of a text, honouring strings. */
function balancedSpan(text: string): string | undefined {
  const start = text.search(/[[{]/);
  if (start < 0) return undefined;
  const open = text[start]!;
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i]!;
    if (inString) {
      if (c === '\\') i++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === open) depth++;
    else if (c === close && --depth === 0) return text.slice(start, i + 1);
  }
  return undefined;
}

/**
 * Read the JSON out of a model's answer: the whole text, else a fenced ```json block, else the first balanced
 * object or array. `<think>` blocks are ignored. `ok: false` when there is no JSON in it.
 */
export function jsonFromText(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const clean = splitThinkTags(text).text.trim();
  const tries: string[] = [clean];
  const fence = /```(?:json|JSON)?\s*\n?([\s\S]*?)```/.exec(clean);
  if (fence?.[1]) tries.push(fence[1].trim());
  const span = balancedSpan(clean);
  if (span) tries.push(span);
  for (const t of tries) {
    if (t === '') continue;
    try {
      return { ok: true, value: JSON.parse(t) as unknown };
    } catch {
      // try the next reading
    }
  }
  return { ok: false };
}

/** The model's answer was still not valid structured output after one repair. */
export class StructuredAnswerError extends WeaveIntelError {
  readonly problems: readonly string[];
  constructor(opts: { message: string; problems?: readonly string[]; provider?: string; answer?: string }) {
    super({
      code: 'MODEL_ERROR',
      message: opts.message,
      ...(opts.provider !== undefined ? { provider: opts.provider } : {}),
      details: { problems: opts.problems ?? [], ...(opts.answer !== undefined ? { answer: opts.answer.slice(0, 500) } : {}) },
    });
    this.name = 'StructuredAnswerError';
    this.problems = opts.problems ?? [];
  }
}

/** True for a {@link StructuredAnswerError}, across package copies. */
export function isStructuredAnswerError(err: unknown): err is StructuredAnswerError {
  return err instanceof Error && err.name === 'StructuredAnswerError';
}
