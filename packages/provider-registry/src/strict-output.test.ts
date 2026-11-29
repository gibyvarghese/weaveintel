// SPDX-License-Identifier: MIT
/**
 * Strict structured output through the OpenAI-compatible adapter, against a fake transport (nothing leaves the
 * process). OpenAI's strict mode refuses a schema that leaves a property out of `required` with a 400, so a strict
 * answer or a strict tool is sent in the shape strict mode accepts, and read back as the caller's schema meant it.
 */
import { describe, expect, it } from 'vitest';
import { weaveContext } from '@weaveintel/core';
import { openAICompatibleAdapter } from './adapters/openai-compatible.js';
import type { AdapterCall, ModelDescription, ProviderDescription, WireRequest } from './types.js';

type Json = Record<string, unknown>;

function fakeCall(reply: Json): { call: AdapterCall; sent: Json[] } {
  const sent: Json[] = [];
  const call: AdapterCall = {
    provider: { id: 'o', kind: 'openai-compatible', baseUrl: 'https://api.openai.test/v1', secrets: { apiKey: 'v' } } as ProviderDescription,
    ctx: weaveContext(),
    tokens: { get: () => undefined, set: () => undefined } as unknown as AdapterCall['tokens'],
    transport: {
      async send(r: WireRequest) { sent.push(JSON.parse(String(r.body))); return { status: 200, headers: new Headers(), text: JSON.stringify(reply) }; },
      async open() { throw new Error('not used'); },
    },
    secret: async () => 'k',
    optionalSecret: async (slot) => (slot === 'apiKey' ? 'k' : undefined),
    protect: () => undefined,
    checkEndpoint: async () => undefined,
  };
  return { call, sent };
}

const MODEL: ModelDescription = { id: 'gpt-test', kind: 'chat', capabilities: ['tools'] };
// The shape of a skill chooser's answer: `skill` and `options` are optional.
const SCHEMA = {
  type: 'object',
  properties: { choice: { type: 'string', enum: ['skill', 'none'] }, skill: { type: 'string' }, options: { type: 'array', items: { type: 'string' } }, reason: { type: 'string' } },
  required: ['choice', 'reason'],
  additionalProperties: false,
};
const message = (m: Json): Json => ({ id: 'r1', choices: [{ message: m, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } });

describe('strict structured output (OpenAI-compatible)', () => {
  it('sends a strict answer schema with every property required and the optional ones nullable', async () => {
    const { call, sent } = fakeCall(message({ content: '{"choice":"none","skill":null,"options":null,"reason":"chat"}' }));
    const out = await openAICompatibleAdapter().generate!(call, MODEL, { messages: [{ role: 'user', content: 'hi' }], responseFormat: { type: 'json_schema', name: 'skill_select', strict: true, schema: SCHEMA } });
    const sentSchema = ((sent[0]!['response_format'] as Json)['json_schema'] as Json)['schema'] as Json;
    expect(sentSchema['required']).toEqual(['choice', 'skill', 'options', 'reason']);
    expect((sentSchema['properties'] as Json)['skill']).toEqual({ anyOf: [{ type: 'string' }, { type: 'null' }] });
    expect(sentSchema['additionalProperties']).toBe(false);
    // Read back as the caller's schema meant it: the optional fields left out are absent, not null.
    expect(JSON.parse(out.content)).toEqual({ choice: 'none', reason: 'chat' });
  });

  it('leaves a non-strict schema exactly as given', async () => {
    const { call, sent } = fakeCall(message({ content: '{"choice":"none","reason":"chat"}' }));
    await openAICompatibleAdapter().generate!(call, MODEL, { messages: [{ role: 'user', content: 'hi' }], responseFormat: { type: 'json_schema', name: 's', schema: SCHEMA } });
    expect(((sent[0]!['response_format'] as Json)['json_schema'] as Json)['schema']).toEqual(SCHEMA);
  });

  it('sends a strict tool in the shape strict mode accepts and reads its arguments back', async () => {
    const params = { type: 'object', properties: { words: { type: 'string' }, limit: { type: 'number' } }, required: ['words'] };
    const { call, sent } = fakeCall(message({ content: '', tool_calls: [{ id: 't1', type: 'function', function: { name: 'find', arguments: '{"words":"vpn","limit":null}' } }] }));
    const out = await openAICompatibleAdapter().generate!(call, MODEL, {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'find', description: 'Find', parameters: params, strict: true }, { name: 'loose', description: 'Loose', parameters: params }],
    });
    const [strictTool, looseTool] = (sent[0]!['tools'] as Json[]).map((t) => t['function'] as Json);
    expect((strictTool!['parameters'] as Json)['required']).toEqual(['words', 'limit']);
    expect((strictTool!['parameters'] as Json)['additionalProperties']).toBe(false);
    expect(looseTool!['parameters']).toEqual(params);
    expect(JSON.parse(out.toolCalls![0]!.arguments)).toEqual({ words: 'vpn' });
  });
});
