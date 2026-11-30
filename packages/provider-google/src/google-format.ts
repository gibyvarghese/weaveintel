import type { AgenticProfile, ContentPart, ModelRequest, ModelResponse, CapabilityId, ReasoningPart } from '@weaveintel/core';
import { Capabilities, profileFromCapabilities, replayableReasoning, unsupportedPart, type ModelCapabilityProfile } from '@weaveintel/core';
import { googleAdapter, translate } from '@weaveintel/tools/schema';

export interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  fileData?: { mimeType: string; fileUri: string };
  functionCall?: { name: string; args: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  /** Gemini's signature over its reasoning; must come back on the same part, unchanged. */
  thoughtSignature?: string;
  thought?: boolean;
}

export interface GeminiContent {
  role: 'user' | 'model' | 'function';
  parts: GeminiPart[];
}

/**
 * How a Gemini model's thinking is controlled. `budget` (2.5): `thinkingBudget` tokens, `-1` dynamic, `offBudget`
 * the lowest it takes (0 turns it off where allowed). `level` (3.x): `thinkingLevel`, from the `levels` it takes,
 * lowest first.
 */
export type GeminiThinkingStyle =
  | { readonly kind: 'budget'; readonly offBudget: number }
  | { readonly kind: 'level'; readonly levels: readonly string[] };

export interface GeminiModelMetadata {
  pattern: RegExp;
  capabilities: CapabilityId[];
  maxContextTokens: number;
  maxOutputTokens: number;
  /** Absent: the model does not think. */
  thinking?: GeminiThinkingStyle;
  /** How the model behaves as an agent. Absent: unknown (the weakest agent). */
  agentic?: AgenticProfile;
}

export interface ParsedCandidate {
  text: string;
  reasoning: string;
  /** `signature`: the thought signature Gemini put on that functionCall part. */
  toolCalls: Array<{ id: string; name: string; arguments: string; signature?: string }>;
  finishReason: string | undefined;
  /** A thought signature on a text part (not on a function call). */
  textSignature?: string;
}

export const GOOGLE_PROVIDER = 'google';

/**
 * The reasoning parts of a parsed candidate: one `signed` part per signed function call (`ref` = the id the caller
 * gave that call), one for a signed text part (no `ref`), and the readable thought summary as a `text` part.
 */
export function geminiReasoningParts(
  parsed: ParsedCandidate,
  toolCallIds: readonly string[],
  model: string,
): ReasoningPart[] {
  const parts: ReasoningPart[] = [];
  if (parsed.reasoning) parts.push({ provider: GOOGLE_PROVIDER, model, kind: 'text', text: parsed.reasoning });
  if (parsed.textSignature) parts.push({ provider: GOOGLE_PROVIDER, model, kind: 'signed', signature: parsed.textSignature });
  parsed.toolCalls.forEach((tc, i) => {
    if (tc.signature) parts.push({ provider: GOOGLE_PROVIDER, model, kind: 'signed', signature: tc.signature, ref: toolCallIds[i] ?? tc.id });
  });
  return parts;
}

/** Who the request is for, so earlier signatures can be put back. */
export interface GeminiRequestContext {
  readonly modelId?: string;
  readonly reasoningReplay?: AgenticProfile['reasoningReplay'];
}

const mimeOf = (m: string | undefined, fallback: string): string => (m ?? fallback).split(';')[0]!.trim().toLowerCase();

/** File types Gemini reads inline: PDF, text, images, audio and video. Office files are not among them. */
export function geminiReadsMime(mime: string): boolean {
  return mime === 'application/pdf' || /^(text|image|audio|video)\//.test(mime);
}

/**
 * Translate one content part for Gemini. Every part is sent properly or
 * refused with an `UnsupportedContentError` naming the capability: a part
 * with no content is never sent as an empty inline blob, and file types
 * Gemini cannot read (Word, Excel, zip ...) are refused rather than sent blind.
 */
export function partToGeminiPart(part: ContentPart, who: { provider?: string; modelId?: string } = { provider: 'google' }): GeminiPart {
  if (part.type === 'text') return { text: part.text };
  if (part.type !== 'image' && part.type !== 'audio' && part.type !== 'file') {
    throw unsupportedPart(part, who);
  }
  const fallback = part.type === 'image' ? 'image/png' : part.type === 'audio' ? 'audio/wav' : 'application/octet-stream';
  const mime = mimeOf(part.mimeType, fallback);
  if (part.type === 'file' && !geminiReadsMime(mime)) throw unsupportedPart(part, who);
  if (part.base64) return { inlineData: { mimeType: mime, data: part.base64 } };
  if (part.url && /^(https?|gs):\/\//.test(part.url)) return { fileData: { mimeType: mime, fileUri: part.url } };
  throw unsupportedPart(part, { ...who, reason: part.url ? 'only http(s) or gs:// links can be sent' : 'the part has no content' });
}

export function buildGeminiRequest(
  request: ModelRequest,
  who: GeminiRequestContext = {},
): { contents: GeminiContent[]; systemInstruction?: GeminiContent } {
  const contents: GeminiContent[] = [];
  let systemInstruction: GeminiContent | undefined;
  const replay = who.reasoningReplay ?? (who.modelId ? resolveGeminiMetadata(who.modelId).agentic?.reasoningReplay : undefined) ?? 'none';

  for (const msg of request.messages) {
    if (msg.role === 'system') {
      // A system instruction carries text only: any other part is refused, never dropped.
      const text = typeof msg.content === 'string' ? msg.content : msg.content
        .map((p) => {
          if (p.type === 'text') return p.text;
          throw unsupportedPart(p, { provider: 'google', reason: 'a system instruction takes only text' });
        })
        .join('\n');
      const existing = systemInstruction?.parts[0]?.text ?? '';
      systemInstruction = {
        role: 'user',
        parts: [{ text: existing ? `${existing}\n${text}` : text }],
      };
      continue;
    }

    if (msg.role === 'tool' && msg.toolCallId) {
      let payload: Record<string, unknown>;
      const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
      try {
        const parsed = JSON.parse(raw) as unknown;
        payload = (parsed && typeof parsed === 'object') ? (parsed as Record<string, unknown>) : { result: parsed };
      } catch {
        payload = { result: raw };
      }
      contents.push({
        role: 'function',
        parts: [{
          functionResponse: { name: msg.name ?? msg.toolCallId, response: payload },
        }],
      });
      continue;
    }

    const role: GeminiContent['role'] = msg.role === 'assistant' ? 'model' : 'user';
    const parts: GeminiPart[] = [];

    if (typeof msg.content === 'string') {
      if (msg.content) parts.push({ text: msg.content });
    } else {
      for (const cp of msg.content) parts.push(partToGeminiPart(cp));
    }

    const signed = msg.role === 'assistant' && who.modelId
      ? replayableReasoning(msg.reasoning, GOOGLE_PROVIDER, who.modelId, replay).filter((p) => p.kind === 'signed' && p.signature)
      : [];
    const byCall = new Map(signed.filter((p) => p.ref).map((p) => [p.ref!, p.signature!]));

    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      for (const tc of msg.toolCalls) {
        let args: Record<string, unknown> = {};
        try {
          args = JSON.parse(tc.arguments || '{}') as Record<string, unknown>;
        } catch {
          // keep empty
        }
        const signature = byCall.get(tc.id);
        parts.push({ functionCall: { name: tc.name, args }, ...(signature ? { thoughtSignature: signature } : {}) });
      }
    }

    if (parts.length === 0) parts.push({ text: '' });
    // A signature that belonged to a text part goes back on the first text part.
    const textSig = signed.find((p) => !p.ref)?.signature;
    if (textSig) {
      const target = parts.find((p) => p.text !== undefined) ?? parts[0]!;
      if (!target.thoughtSignature) target.thoughtSignature = textSig;
    }
    contents.push({ role, parts });
  }

  return { contents, systemInstruction };
}

export function buildGeminiTools(tools: ModelRequest['tools']): unknown[] | undefined {
  if (!tools?.length) return undefined;
  return translate(tools, googleAdapter);
}

export function buildGeminiToolConfig(
  toolChoice: ModelRequest['toolChoice'],
): Record<string, unknown> | undefined {
  if (!toolChoice) return undefined;
  if (typeof toolChoice === 'string') {
    switch (toolChoice) {
      case 'auto':
        return { functionCallingConfig: { mode: 'AUTO' } };
      case 'none':
        return { functionCallingConfig: { mode: 'NONE' } };
      case 'required':
        return { functionCallingConfig: { mode: 'ANY' } };
      default:
        return { functionCallingConfig: { mode: 'AUTO' } };
    }
  }
  return {
    functionCallingConfig: { mode: 'ANY', allowedFunctionNames: [toolChoice.name] },
  };
}

const GEMINI_FULL: CapabilityId[] = [
  Capabilities.Chat,
  Capabilities.Streaming,
  Capabilities.ToolCalling,
  Capabilities.StructuredOutput,
  Capabilities.Vision,
  Capabilities.PdfInput,
  Capabilities.AudioInput,
  Capabilities.DocumentInput,
  Capabilities.Multimodal,
  Capabilities.Reasoning,
];

const geminiAgent = (over: Partial<AgenticProfile> & Pick<AgenticProfile, 'reasoningControl'>): AgenticProfile => ({
  toolCalling: 'native',
  parallelToolCalls: true,
  forcedToolChoice: true,
  toolBudget: 64,
  structured: 'json_schema',
  reasoningReplay: 'signed',
  promptCache: 'automatic',
  serverTools: ['web_search', 'code_execution'],
  ...over,
});

export const GEMINI_MODEL_METADATA: GeminiModelMetadata[] = [
  {
    // Gemini 3 Pro: thinking levels, cannot be turned off; signatures are required on function calls.
    pattern: /gemini-3(?:\.\d)?-pro/i,
    capabilities: GEMINI_FULL,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 65_536,
    thinking: { kind: 'level', levels: ['low', 'high'] },
    agentic: geminiAgent({ reasoningControl: 'always', toolBudget: 128 }),
  },
  {
    pattern: /gemini-3(?:\.\d)?-flash/i,
    capabilities: GEMINI_FULL,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 65_536,
    thinking: { kind: 'level', levels: ['minimal', 'low', 'medium', 'high'] },
    agentic: geminiAgent({ reasoningControl: 'effort', toolBudget: 96 }),
  },
  {
    // Gemini 2.5 Pro: a thinking budget, at least 128 tokens (cannot be turned off).
    pattern: /gemini-2\.5-pro/i,
    capabilities: GEMINI_FULL,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 65_536,
    thinking: { kind: 'budget', offBudget: 128 },
    agentic: geminiAgent({ reasoningControl: 'always' }),
  },
  {
    // Gemini 2.5 Flash / Flash-Lite: a thinking budget; 0 turns it off.
    pattern: /gemini-2\.5-flash/i,
    capabilities: GEMINI_FULL,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 65_536,
    thinking: { kind: 'budget', offBudget: 0 },
    agentic: geminiAgent({ reasoningControl: 'budget' }),
  },
  {
    // Other 2.x / 3.x Pro and Flash (2.0 and earlier do not think).
    pattern: /gemini-(2\.\d|3\.\d|2|3)(?:\.\d)?-(pro|flash)/i,
    capabilities: GEMINI_FULL,
    maxContextTokens: 1_048_576,
    maxOutputTokens: 65_536,
    agentic: geminiAgent({ reasoningControl: 'none', reasoningReplay: 'none', toolBudget: 32 }),
  },
  {
    pattern: /gemini-1\.5-(pro|flash)/i,
    capabilities: [
      Capabilities.Chat,
      Capabilities.Streaming,
      Capabilities.ToolCalling,
      Capabilities.StructuredOutput,
      Capabilities.Vision,
      Capabilities.PdfInput,
      Capabilities.AudioInput,
      Capabilities.DocumentInput,
      Capabilities.Multimodal,
    ],
    maxContextTokens: 1_048_576,
    maxOutputTokens: 8_192,
  },
  {
    pattern: /gemini/i,
    capabilities: [
      Capabilities.Chat,
      Capabilities.Streaming,
      Capabilities.ToolCalling,
      Capabilities.Vision,
      Capabilities.PdfInput,
      Capabilities.AudioInput,
      Capabilities.DocumentInput,
      Capabilities.Multimodal,
    ],
    maxContextTokens: 32_768,
    maxOutputTokens: 8_192,
  },
];

const EFFORT_BUDGET = { low: 1_024, medium: 8_192, high: 24_576 } as const;

/**
 * The `thinkingConfig` for a typed reasoning request on this model, or undefined to leave the default. A model
 * with no thinking style gets nothing. `includeThoughts` asks for readable thought summaries.
 */
export function geminiThinkingConfig(meta: GeminiModelMetadata, reasoning: ModelRequest['reasoning']): Record<string, unknown> | undefined {
  const style = meta.thinking;
  if (!reasoning || !style) return undefined;
  const include = reasoning.summary ? { includeThoughts: true } : {};
  if (style.kind === 'budget') {
    if (reasoning.mode === 'off') return { thinkingBudget: style.offBudget };
    if (reasoning.mode === 'auto' && reasoning.budgetTokens === undefined && reasoning.effort === undefined) return { thinkingBudget: -1, ...include };
    const budget = reasoning.budgetTokens ?? EFFORT_BUDGET[reasoning.effort ?? 'medium'];
    return { thinkingBudget: Math.max(budget, style.offBudget), ...include };
  }
  const levels = style.levels;
  if (reasoning.mode === 'off') return { thinkingLevel: levels[0] };
  if (!reasoning.effort) return Object.keys(include).length ? include : undefined;
  // The asked-for level, or the next higher one this model takes.
  const order = ['minimal', 'low', 'medium', 'high'];
  const want = order.indexOf(reasoning.effort);
  const level = levels.find((l) => order.indexOf(l) >= want) ?? levels[levels.length - 1]!;
  return { thinkingLevel: level, ...include };
}

export const GEMINI_DEFAULT_METADATA: GeminiModelMetadata = {
  pattern: /.*/,
  capabilities: [Capabilities.Chat, Capabilities.Streaming],
  maxContextTokens: 32_768,
  maxOutputTokens: 8_192,
};

export function resolveGeminiMetadata(modelId: string): GeminiModelMetadata {
  return GEMINI_MODEL_METADATA.find((m) => m.pattern.test(modelId)) ?? GEMINI_DEFAULT_METADATA;
}

/** What a Gemini model reads and does, as a capability profile (with the row's agent part). */
export function googleCapabilityProfile(modelId: string): ModelCapabilityProfile {
  const meta = resolveGeminiMetadata(modelId);
  const profile = profileFromCapabilities(
    meta.capabilities,
    { maxContextTokens: meta.maxContextTokens, maxOutputTokens: meta.maxOutputTokens },
    { documentMimeTypes: ['application/pdf', 'text/*'], acceptsUrls: true },
  );
  return meta.agentic ? { ...profile, agentic: meta.agentic } : profile;
}

export function mapFinishReason(reason: string | undefined): ModelResponse['finishReason'] {
  switch (reason) {
    case 'STOP':
      return 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'PROHIBITED_CONTENT':
    case 'BLOCKLIST':
      return 'content_filter';
    case 'TOOL_CODE':
    case 'MALFORMED_FUNCTION_CALL':
      return 'tool_calls';
    default:
      return 'stop';
  }
}

export function parseCandidate(candidate: Record<string, unknown> | undefined): ParsedCandidate {
  const result: ParsedCandidate = {
    text: '',
    reasoning: '',
    toolCalls: [],
    finishReason: candidate?.['finishReason'] as string | undefined,
  };
  const content = candidate?.['content'] as Record<string, unknown> | undefined;
  const parts = content?.['parts'];
  if (!Array.isArray(parts)) return result;

  let toolIndex = 0;
  for (const raw of parts as Array<Record<string, unknown>>) {
    const signature = typeof raw['thoughtSignature'] === 'string' ? raw['thoughtSignature'] : undefined;
    if (typeof raw['text'] === 'string') {
      if (raw['thought'] === true) {
        result.reasoning += raw['text'] as string;
      } else {
        result.text += raw['text'] as string;
      }
      if (signature && !result.textSignature) result.textSignature = signature;
      continue;
    }
    const fc = raw['functionCall'] as Record<string, unknown> | undefined;
    if (fc && typeof fc['name'] === 'string') {
      result.toolCalls.push({
        id: `gemini-tool-${toolIndex++}`,
        name: String(fc['name']),
        arguments: JSON.stringify(fc['args'] ?? {}),
        ...(signature ? { signature } : {}),
      });
    } else if (signature && !result.textSignature) {
      result.textSignature = signature;
    }
  }
  return result;
}

export function parseUsage(raw: Record<string, unknown>): ModelResponse['usage'] {
  const usage = raw['usageMetadata'] as Record<string, number> | undefined;
  return {
    promptTokens: usage?.['promptTokenCount'] ?? 0,
    completionTokens: usage?.['candidatesTokenCount'] ?? 0,
    totalTokens:
      usage?.['totalTokenCount'] ??
      ((usage?.['promptTokenCount'] ?? 0) + (usage?.['candidatesTokenCount'] ?? 0)),
  };
}
