import { describe, expect, it } from 'vitest';
import { dropAddedNulls, readStrictAnswer, toStrictSchema } from './openai-strict.js';

const select = {
  type: 'object',
  properties: {
    choice: { type: 'string', enum: ['skill', 'none'] },
    skill: { type: 'string' },
    picks: { type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, why: { type: 'string' } }, required: ['key'] } },
    note: { type: ['string', 'null'] },
  },
  required: ['choice'],
};

describe('toStrictSchema', () => {
  it('lists every property as required, makes the optional ones nullable, closes every object', () => {
    expect(toStrictSchema(select)).toEqual({
      type: 'object',
      properties: {
        choice: { type: 'string', enum: ['skill', 'none'] },
        skill: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        picks: { anyOf: [{ type: 'array', items: { type: 'object', properties: { key: { type: 'string' }, why: { anyOf: [{ type: 'string' }, { type: 'null' }] } }, required: ['key', 'why'], additionalProperties: false } }, { type: 'null' }] },
        note: { anyOf: [{ type: ['string', 'null'] }, { type: 'null' }] },
      },
      required: ['choice', 'skill', 'picks', 'note'],
      additionalProperties: false,
    });
  });
});

describe('reading a strict answer back', () => {
  it('drops the nulls strict mode forced for optional fields, keeps nulls the schema allows', () => {
    expect(dropAddedNulls({ choice: 'none', skill: null, picks: [{ key: 'a', why: null }], note: null }, select))
      .toEqual({ choice: 'none', picks: [{ key: 'a' }], note: null });
  });

  it('leaves text that is not JSON alone', () => {
    expect(readStrictAnswer('not json', select)).toBe('not json');
    expect(readStrictAnswer('{"choice":"skill","skill":"x"}', select)).toBe('{"choice":"skill","skill":"x"}');
  });
});
