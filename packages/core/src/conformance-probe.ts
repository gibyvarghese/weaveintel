// SPDX-License-Identifier: MIT
/**
 * @weaveintel/core — Conformance probe
 *
 * In plain words: when an operator adds a connection ("our Azure deployment",
 * "a vLLM server in the tenant's network"), what it can really do is not known
 * until it is tried. This probe sends a handful of TINY requests — a one-word
 * chat, a 32×32 red square, a one-line PDF, a JSON-schema question, one tool
 * offer, one embedding — and writes down what worked as a measured
 * `ModelCapabilityProfile`. Hosts run it when a connection is saved and on a
 * schedule, and route on the result.
 *
 * The agent cases measure the `agentic` part of the profile: does a native tool
 * call work unforced, can a tool call be forced, do two independent tools come
 * back in one step, and does a two-step tool call with reasoning on succeed when
 * the first step's reasoning is handed back (the test that a provider's signed
 * reasoning round-trips). What cannot be measured this way (how thinking is
 * controlled, caching, a tool budget) comes from `declaredAgentic`, else the
 * weakest value.
 *
 * It makes real calls through the models it is given. It never sends tenant
 * content: every input is fixed and harmless. Tests pass deterministic stand-ins.
 */

import type { ExecutionContext } from './context.js';
import type { EmbeddingModel, Model, ModelRequest, ModelResponse } from './models.js';
import {
  ModelFeatures,
  WEAKEST_AGENT,
  isUnsupportedContentError,
  type AgentProbeCase,
  type AgenticProfile,
  type ModelCapabilityProfile,
  type ModelFeature,
  type ProbeEvidence,
} from './model-profile.js';

/** The value the probe's tool returns in the two-step reasoning case. */
export const PROBE_TOOL_VALUE = '7319';

/** A 32×32 solid red PNG. */
export const PROBE_RED_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAJ0lEQVR42u3NsQkAAAjAsP7/tF7hIASyp6lTCQQCgUAgEAgEgi/BAjLD/C5w/SM9AAAAAElFTkSuQmCC';

/** The number written in the probe PDF. */
export const PROBE_PDF_CODE = '4721';

/** A one-page PDF that says "Probe code 4721". Built here so no fixture file is needed. */
export function buildProbePdfBase64(text = `Probe code ${PROBE_PDF_CODE}`): string {
  const escaped = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  const stream = `BT /F1 24 Tf 72 720 Td (${escaped}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
  });
  const xrefAt = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefAt}\n%%EOF\n`;
  return btoa(out);
}

export interface ProbeAudioSample {
  readonly base64: string;
  readonly mimeType: string;
  /** A word that must appear (case-insensitively) in the model's answer. */
  readonly expectWord: string;
}

export interface ProbeOptions {
  /** The chat model to probe. */
  readonly chat?: Model;
  /** The embedding model to probe. */
  readonly embedding?: EmbeddingModel;
  /** Audio is probed only with a sample the host provides (the library ships no recordings). */
  readonly audioSample?: ProbeAudioSample;
  /** Features to skip (each costs one small call). */
  readonly skip?: readonly ModelFeature[];
  /** Clock, for tests. */
  readonly now?: () => number;
  /** Skip the agent cases (each costs one or two small calls). */
  readonly skipAgentic?: boolean;
  /** Agent values the probe cannot measure (reasoning control, caching, tool budget, server tools). */
  readonly declaredAgentic?: Partial<AgenticProfile>;
}

/** The measured profile, plus whether the plain chat round trip worked at all. */
export interface ProbeResult {
  readonly profile: ModelCapabilityProfile;
  readonly chatOk: boolean;
  readonly evidence: readonly ProbeEvidence[];
}

const short = (s: string): string => (s.length > 60 ? `${s.slice(0, 57)}...` : s);

/**
 * Measure what a connection can do. Each check is independent: one failure
 * never stops the rest. A refusal by the adapter (`UNSUPPORTED_CONTENT`) and a
 * wrong answer both count as "not supported".
 */
export async function probeModelProfile(ctx: ExecutionContext, opts: ProbeOptions): Promise<ProbeResult> {
  const now = opts.now ?? Date.now;
  const evidence: ProbeEvidence[] = [];
  const skip = new Set(opts.skip ?? []);
  const results = new Map<string, boolean>();

  async function check(
    feature: ModelFeature,
    label: string,
    run: () => Promise<{ ok: boolean; note: string }>,
  ): Promise<boolean> {
    if (skip.has(feature)) return false;
    const started = now();
    try {
      const { ok, note } = await run();
      evidence.push({ feature, ok, note: `${label}: ${note}`, latencyMs: now() - started });
      results.set(feature, ok);
      return ok;
    } catch (err) {
      const code = (err as { code?: string }).code ?? 'ERROR';
      const note = isUnsupportedContentError(err) ? 'refused by the adapter' : `failed (${code})`;
      evidence.push({ feature, ok: false, note: `${label}: ${note}`, latencyMs: now() - started });
      results.set(feature, false);
      return false;
    }
  }

  const chat = opts.chat;
  let chatOk = false;
  let agentic: AgenticProfile | undefined;
  if (chat) {
    const ask = (request: ModelRequest): Promise<ModelResponse> => chat.generate(ctx, { maxTokens: 64, temperature: 0, ...request });
    const started = now();
    try {
      const res = await ask({ messages: [{ role: 'user', content: 'Reply with the single word PONG.' }] });
      chatOk = /pong/i.test(res.content);
      evidence.push({ feature: 'chat', ok: chatOk, note: `plain chat: replied "${short(res.content)}"`, latencyMs: now() - started });
    } catch (err) {
      evidence.push({ feature: 'chat', ok: false, note: `plain chat: failed (${(err as { code?: string }).code ?? 'ERROR'})`, latencyMs: now() - started });
    }

    if (chatOk) {
      await check(ModelFeatures.Vision, 'red square image', async () => {
        const res = await ask({
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'What single colour fills this image? Answer with one word.' },
              { type: 'image', base64: PROBE_RED_PNG_BASE64, mimeType: 'image/png' },
            ],
          }],
        });
        return { ok: /red/i.test(res.content), note: `replied "${short(res.content)}"` };
      });

      await check(ModelFeatures.Pdf, 'one-line PDF', async () => {
        const res = await ask({
          messages: [{
            role: 'user',
            content: [
              { type: 'text', text: 'What number is written in this document? Answer with the number only.' },
              { type: 'file', base64: buildProbePdfBase64(), mimeType: 'application/pdf', filename: 'probe.pdf' },
            ],
          }],
        });
        return { ok: res.content.includes(PROBE_PDF_CODE), note: `replied "${short(res.content)}"` };
      });

      await check(ModelFeatures.StructuredOutput, 'JSON schema answer', async () => {
        const res = await ask({
          messages: [{ role: 'user', content: 'What is 2 + 3? Answer in the requested JSON format.' }],
          responseFormat: {
            type: 'json_schema',
            name: 'probe_answer',
            strict: true,
            schema: {
              type: 'object',
              properties: { answer: { type: 'integer' } },
              required: ['answer'],
              additionalProperties: false,
            },
          },
        });
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.content);
        } catch {
          return { ok: false, note: 'the answer was not JSON' };
        }
        const ok = typeof parsed === 'object' && parsed !== null && (parsed as { answer?: unknown }).answer === 5;
        return { ok, note: ok ? 'valid JSON with the right answer' : 'JSON without the right answer' };
      });

      await check(ModelFeatures.ToolUse, 'one tool offer', async () => {
        const res = await ask({
          messages: [{ role: 'user', content: 'Call the probe_value tool.' }],
          tools: [{ name: 'probe_value', description: 'Returns a fixed probe value.', parameters: { type: 'object', properties: {} } }],
          toolChoice: { name: 'probe_value' },
        });
        const ok = (res.toolCalls ?? []).some((c) => c.name === 'probe_value');
        return { ok, note: ok ? 'called the tool' : 'did not call the tool' };
      });

      if (!opts.skipAgentic) agentic = await probeAgentic(ask, evidence, now, results.get(ModelFeatures.StructuredOutput) ?? false, opts.declaredAgentic);

      const sample = opts.audioSample;
      if (sample) {
        await check(ModelFeatures.AudioIn, 'host audio sample', async () => {
          const res = await ask({
            messages: [{
              role: 'user',
              content: [
                { type: 'text', text: 'Transcribe this audio.' },
                { type: 'audio', base64: sample.base64, mimeType: sample.mimeType },
              ],
            }],
          });
          const ok = res.content.toLowerCase().includes(sample.expectWord.toLowerCase());
          return { ok, note: ok ? 'the expected word was heard' : 'the expected word was not heard' };
        });
      }
    }
  }

  let embedding: ModelCapabilityProfile['embedding'];
  const embedder = opts.embedding;
  if (embedder && !skip.has(ModelFeatures.Embedding)) {
    const started = now();
    try {
      const res = await embedder.embed(ctx, { input: ['probe'] });
      const dims = res.embeddings[0]?.length ?? 0;
      const ok = dims > 0 && res.embeddings[0]!.every((n) => Number.isFinite(n));
      evidence.push({ feature: ModelFeatures.Embedding, ok, note: `one embedding: ${dims} numbers`, latencyMs: now() - started });
      if (ok) embedding = { dimensions: dims, inputs: ['text'] };
    } catch (err) {
      evidence.push({ feature: ModelFeatures.Embedding, ok: false, note: `one embedding: failed (${(err as { code?: string }).code ?? 'ERROR'})`, latencyMs: now() - started });
    }
  }

  const profile: ModelCapabilityProfile = {
    vision: results.get(ModelFeatures.Vision) ?? false,
    pdf: results.get(ModelFeatures.Pdf) ?? false,
    audioIn: results.get(ModelFeatures.AudioIn) ?? false,
    structuredOutput: results.get(ModelFeatures.StructuredOutput) ?? false,
    toolUse: results.get(ModelFeatures.ToolUse) ?? false,
    ...(chat?.info.maxContextTokens !== undefined ? { contextTokens: chat.info.maxContextTokens } : {}),
    ...(chat?.info.maxOutputTokens !== undefined ? { maxOutputTokens: chat.info.maxOutputTokens } : {}),
    ...(embedding ? { embedding } : {}),
    ...(agentic ? { agentic } : {}),
    source: 'measured',
    measuredAt: new Date(now()).toISOString(),
    evidence,
  };
  return { profile, chatOk, evidence };
}

// ─── Agent cases ─────────────────────────────────────────────

const PROBE_TOOL = { name: 'probe_value', description: 'Returns a fixed probe value.', parameters: { type: 'object', properties: {} } };
const PROBE_TOOL_A = { name: 'probe_alpha', description: 'Returns the first fixed probe value.', parameters: { type: 'object', properties: {} } };
const PROBE_TOOL_B = { name: 'probe_beta', description: 'Returns the second fixed probe value.', parameters: { type: 'object', properties: {} } };

async function probeAgentic(
  ask: (request: ModelRequest) => Promise<ModelResponse>,
  evidence: ProbeEvidence[],
  now: () => number,
  structuredOk: boolean,
  declared: Partial<AgenticProfile> | undefined,
): Promise<AgenticProfile> {
  async function run(feature: AgentProbeCase, label: string, fn: () => Promise<{ ok: boolean; note: string }>): Promise<boolean> {
    const started = now();
    try {
      const { ok, note } = await fn();
      evidence.push({ feature, ok, note: `${label}: ${note}`, latencyMs: now() - started });
      return ok;
    } catch (err) {
      evidence.push({ feature, ok: false, note: `${label}: failed (${(err as { code?: string }).code ?? 'ERROR'})`, latencyMs: now() - started });
      return false;
    }
  }

  const native = await run('agent:native_tools', 'unforced tool call', async () => {
    const res = await ask({ messages: [{ role: 'user', content: 'Use the probe_value tool to get the probe value.' }], tools: [PROBE_TOOL], toolChoice: 'auto' });
    const ok = (res.toolCalls ?? []).some((c) => c.name === 'probe_value');
    return { ok, note: ok ? 'called the tool' : 'answered without the tool' };
  });

  const forced = native && await run('agent:forced_tool', 'forced tool call', async () => {
    const res = await ask({ messages: [{ role: 'user', content: 'Say hello.' }], tools: [PROBE_TOOL], toolChoice: 'required' });
    const ok = (res.toolCalls ?? []).some((c) => c.name === 'probe_value');
    return { ok, note: ok ? 'called the tool when forced' : 'did not call the tool when forced' };
  });

  const parallel = native && await run('agent:parallel_tools', 'two tools in one step', async () => {
    const res = await ask({
      messages: [{ role: 'user', content: 'Call probe_alpha and probe_beta now, both in this one reply.' }],
      tools: [PROBE_TOOL_A, PROBE_TOOL_B],
      toolChoice: 'auto',
      parallelToolCalls: true,
    });
    const names = new Set((res.toolCalls ?? []).map((c) => c.name));
    const ok = names.has('probe_alpha') && names.has('probe_beta');
    return { ok, note: ok ? 'both tools in one step' : `${names.size} tool(s) in one step` };
  });

  // Two steps with reasoning on: the first step's reasoning goes back on the assistant turn unchanged.
  let replay: AgenticProfile['reasoningReplay'] = 'none';
  if (native) {
    await run('agent:reasoning_replay', 'two-step tool call with reasoning', async () => {
      const question = `Call probe_value, then reply with the value it returns.`;
      const reasoning = { mode: 'on' as const, effort: 'low' as const };
      const first = await ask({ messages: [{ role: 'user', content: question }], tools: [PROBE_TOOL], toolChoice: 'auto', reasoning, maxTokens: 2048 });
      const call = (first.toolCalls ?? []).find((c) => c.name === 'probe_value');
      if (!call) return { ok: false, note: 'the first step did not call the tool' };
      const parts = first.reasoningParts ?? [];
      const second = await ask({
        messages: [
          { role: 'user', content: question },
          { role: 'assistant', content: first.content, toolCalls: first.toolCalls, ...(parts.length ? { reasoning: parts } : {}) },
          { role: 'tool', toolCallId: call.id, name: call.name, content: PROBE_TOOL_VALUE },
        ],
        tools: [PROBE_TOOL],
        reasoning,
        maxTokens: 2048,
      });
      const ok = second.content.includes(PROBE_TOOL_VALUE);
      const signed = parts.some((p) => p.kind !== 'text');
      replay = !ok ? 'none' : signed ? 'signed' : parts.length > 0 ? 'drop' : 'none';
      return { ok, note: ok ? `succeeded (${parts.length} reasoning part(s) handed back, replay ${replay})` : 'the second step did not use the tool result' };
    });
  }

  return {
    ...WEAKEST_AGENT,
    ...declared,
    toolCalling: native ? 'native' : declared?.toolCalling === 'none' ? 'none' : 'prompted',
    parallelToolCalls: parallel,
    forcedToolChoice: forced,
    structured: structuredOk ? 'json_schema' : (declared?.structured ?? WEAKEST_AGENT.structured),
    reasoningControl: declared?.reasoningControl ?? WEAKEST_AGENT.reasoningControl,
    reasoningReplay: replay,
  };
}
