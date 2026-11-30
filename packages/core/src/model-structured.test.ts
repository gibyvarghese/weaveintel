import { describe, expect, it } from 'vitest';
import { isStructuredAnswerError, jsonFromText, structuredFallbackRequest, StructuredAnswerError } from './index.js';
import type { ModelRequest } from './index.js';

const req: ModelRequest = {
  messages: [{ role: 'system', content: 'Pick one.' }, { role: 'user', content: 'hi' }],
  responseFormat: { type: 'json_schema', name: 'pick', schema: { type: 'object', properties: { a: { type: 'string' } }, required: ['a'] } },
};

describe('structuredFallbackRequest', () => {
  it('leaves a schema-capable model alone', () => {
    expect(structuredFallbackRequest(req, 'json_schema')).toBe(req);
  });
  it('uses JSON mode and writes the schema into the system prompt', () => {
    const r = structuredFallbackRequest(req, 'json_object');
    expect(r.responseFormat).toEqual({ type: 'json_object' });
    expect(String(r.messages[0]!.content)).toContain('"required":["a"]');
    expect(r.messages).toHaveLength(2);
  });
  it('asks a prompted model for a fenced block and sends no response format', () => {
    const r = structuredFallbackRequest({ ...req, messages: [{ role: 'user', content: 'hi' }] }, 'prompted');
    expect(r.responseFormat).toBeUndefined();
    expect(r.messages[0]).toMatchObject({ role: 'system' });
    expect(String(r.messages[0]!.content)).toMatch(/```json/);
  });
});

describe('jsonFromText', () => {
  it('reads plain, fenced, wrapped and thinking-prefixed JSON', () => {
    expect(jsonFromText('{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(jsonFromText('Sure:\n```json\n{"a":"x"}\n```')).toEqual({ ok: true, value: { a: 'x' } });
    expect(jsonFromText('Here it is {"a":"} {"} done')).toEqual({ ok: true, value: { a: '} {' } });
    expect(jsonFromText('<think>{"no":1}</think>{"a":2}')).toEqual({ ok: true, value: { a: 2 } });
  });
  it('says so when there is none', () => {
    expect(jsonFromText('no json here')).toEqual({ ok: false });
  });
});

describe('StructuredAnswerError', () => {
  it('is a typed model error', () => {
    const e = new StructuredAnswerError({ message: 'bad', problems: ['a: required'] });
    expect(e.code).toBe('MODEL_ERROR');
    expect(isStructuredAnswerError(e)).toBe(true);
    expect(e.problems).toEqual(['a: required']);
  });
});
