import { afterEach, describe, expect, it, vi } from 'vitest';
import { weaveContext } from '@weaveintel/core';
import { refusalIn, refusedSettings, resetRefusedSettings, sanitizeOutputSchema } from './anthropic-compat.js';
import { weaveAnthropicModel } from './anthropic.js';

// Route the transport seam through the global fetch each test stubs (see shared.test.ts).
vi.mock('./_fetch.js', () => ({
  anthropicFetch: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  anthropicFetchStream: (input: string, init?: RequestInit) => globalThis.fetch(input, init),
  assertHttpsOrLoopback: async () => undefined,
}));

describe('sanitizeOutputSchema', () => {
  it('drops the keywords structured output refuses, at every depth', () => {
    const out = sanitizeOutputSchema({
      type: 'object',
      properties: {
        picks: { type: 'array', maxItems: 3, minItems: 2, uniqueItems: true, items: { type: 'string', maxLength: 40, minLength: 1 } },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        nested: { anyOf: [{ type: 'object', properties: { n: { type: 'integer', multipleOf: 2 } }, additionalProperties: true }, { type: 'null' }] },
        one: { type: 'array', minItems: 1, items: { type: 'string' } },
      },
      required: ['picks'],
      additionalProperties: true,
    });
    expect(out).toEqual({
      type: 'object',
      properties: {
        picks: { type: 'array', items: { type: 'string' } },
        confidence: { type: 'number' },
        nested: { anyOf: [{ type: 'object', properties: { n: { type: 'integer' } }, additionalProperties: false }, { type: 'null' }] },
        one: { type: 'array', minItems: 1, items: { type: 'string' } },
      },
      required: ['picks'],
      additionalProperties: false,
    });
  });

  it('leaves values that are not schemas alone', () => {
    expect(sanitizeOutputSchema({ type: 'string', enum: ['a', 'b'], description: 'maxLength is a word here' }))
      .toEqual({ type: 'string', enum: ['a', 'b'], description: 'maxLength is a word here' });
  });
});

describe('refusalIn', () => {
  it('reads which setting a 400 refused', () => {
    expect(refusalIn(new Error('Anthropic error (400): `temperature` is deprecated for this model.'))).toBe('sampling');
    expect(refusalIn(new Error("Anthropic error (400): tool_choice type 'any' is not supported for this model"))).toBe('forced_tool');
    expect(refusalIn(new Error('Anthropic error (500): temperature'))).toBeUndefined();
    expect(refusalIn(new Error('Anthropic error (400): messages: empty'))).toBeUndefined();
  });
});

const ok = () => new Response(JSON.stringify({
  id: 'msg_1', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn',
  content: [{ type: 'text', text: '{"a":1}' }], usage: { input_tokens: 1, output_tokens: 1 },
}), { status: 200, headers: { 'content-type': 'application/json' } });
const refused = (message: string) => new Response(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } }), { status: 400 });

describe('a model that refuses a setting', () => {
  afterEach(() => { vi.restoreAllMocks(); resetRefusedSettings(); });

  it('sends once more without sampling settings, then skips them for that model', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return 'temperature' in body ? refused('`temperature` is deprecated for this model.') : ok();
    });
    const model = weaveAnthropicModel('claude-test-new', { apiKey: 'k', baseUrl: 'https://example.com' });
    const req = { messages: [{ role: 'user' as const, content: 'hi' }], temperature: 0, topP: 0.9 };
    const res = await model.generate(weaveContext({}), req);
    expect(res.content).toContain('{"a":1}');
    expect(bodies).toHaveLength(2);
    expect(bodies[1]).not.toHaveProperty('top_p');
    expect([...refusedSettings('claude-test-new')]).toEqual(['sampling']);
    await model.generate(weaveContext({}), req);
    expect(bodies).toHaveLength(3);
    expect(bodies[2]).not.toHaveProperty('temperature');
  });

  it('turns a refused forced tool into auto', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      bodies.push(body);
      return (body['tool_choice'] as { type: string }).type === 'tool' ? refused("tool_choice type 'tool' is not supported") : ok();
    });
    const model = weaveAnthropicModel('claude-test-forced', { apiKey: 'k', baseUrl: 'https://example.com' });
    await model.generate(weaveContext({}), {
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'pick', description: 'pick', parameters: { type: 'object', properties: {} } }],
      toolChoice: { name: 'pick' },
    });
    expect(bodies.map((b) => (b['tool_choice'] as { type: string }).type)).toEqual(['tool', 'auto']);
  });

  it('does not retry a 400 it does not understand', async () => {
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => refused('messages: at least one message is required'));
    const model = weaveAnthropicModel('claude-test-other', { apiKey: 'k', baseUrl: 'https://example.com' });
    await expect(model.generate(weaveContext({}), { messages: [{ role: 'user', content: 'hi' }], temperature: 0 })).rejects.toThrow(/400/);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('cleans the structured-output schema it sends', async () => {
    let sent: Record<string, unknown> = {};
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_u, init) => { sent = JSON.parse(String(init?.body)); return ok(); });
    const model = weaveAnthropicModel('claude-test-schema', { apiKey: 'k', baseUrl: 'https://example.com' });
    await model.generate(weaveContext({}), {
      messages: [{ role: 'user', content: 'hi' }],
      responseFormat: { type: 'json_schema', name: 'x', schema: { type: 'object', properties: { a: { type: 'array', maxItems: 2, items: { type: 'string' } } } } },
    });
    expect((sent['output_config'] as { format: { schema: unknown } }).format.schema)
      .toEqual({ type: 'object', properties: { a: { type: 'array', items: { type: 'string' } } }, additionalProperties: false });
  });
});
