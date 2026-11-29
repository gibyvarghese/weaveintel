import { describe, it, expect } from 'vitest';
import { weaveTool } from '@weaveintel/core';
import { EndTurnSignal } from './end-turn.js';
import {
  answerToText,
  canonicalJson,
  changeText,
  confirmDecision,
  createAskPersonTool,
  createHandoffTool,
  createPendingToolCall,
  declinedText,
  digestToolCall,
  expiredText,
  mismatchText,
  questionOf,
  runConfirmedToolCall,
  type AskPayload,
  type PersonQuestion,
} from './person-tools.js';
import { makeCtx } from './test-helpers.js';

const ctx = makeCtx();
const call = (tool: ReturnType<typeof createAskPersonTool>, args: Record<string, unknown>) => tool.invoke(ctx, { name: tool.schema.name, arguments: args });

describe('ask_person', () => {
  it('ends the turn with a typed question', async () => {
    const tool = createAskPersonTool({ newId: () => 'q1' });
    const err = await call(tool, { prompt: 'Which laptop?', purpose: 'the device', answer: { type: 'choice', options: [{ id: 'a', label: 'MacBook' }, { id: 'b', label: 'ThinkPad' }], allowOther: true } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EndTurnSignal);
    const payload = (err as EndTurnSignal<AskPayload>).payload;
    expect(payload.question).toEqual({ id: 'q1', prompt: 'Which laptop?', purpose: 'the device', answer: { type: 'choice', options: [{ id: 'a', label: 'MacBook' }, { id: 'b', label: 'ThinkPad' }], allowOther: true } });
  });

  it.each([
    [{ type: 'yes_no' }, { type: 'yes_no' }],
    [{ type: 'date_time' }, { type: 'date_time' }],
    [{ type: 'date' }, { type: 'date' }],
    [{ type: 'number' }, { type: 'number' }],
    [undefined, { type: 'text' }],
    [{ type: 'record', table: 'incident' }, { type: 'record', table: 'incident' }],
  ])('accepts the answer type %j', (answer, spec) => {
    const got = questionOf({ prompt: 'When?', purpose: 'p', ...(answer ? { answer } : {}) }, 'q');
    expect(got.ok && got.question.answer).toEqual(spec);
  });

  it.each([
    [{ prompt: 'What is your password?', purpose: 'login' }],
    [{ prompt: 'Paste your API key', purpose: 'connect' }],
    [{ prompt: 'What is the one-time code?', purpose: 'verify' }],
    [{ prompt: 'Which one?', purpose: 'x', answer: { type: 'choice', options: [{ id: 'a', label: 'My access token' }, { id: 'b', label: 'Other' }] } }],
  ])('refuses a prompt that asks for a secret (%j)', async (args) => {
    const out = await call(createAskPersonTool(), args);
    expect(out.isError).toBe(true);
    expect(out.content).toMatch(/Never ask/);
  });

  it('refuses a choice of 1 or 5 options, an unknown type, a record with no table, an empty prompt', async () => {
    const opt = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `o${i}`, label: `Option ${i}` }));
    for (const args of [
      { prompt: 'Pick', purpose: 'p', answer: { type: 'choice', options: opt(1) } },
      { prompt: 'Pick', purpose: 'p', answer: { type: 'choice', options: opt(5) } },
      { prompt: 'Pick', purpose: 'p', answer: { type: 'colour' } },
      { prompt: 'Pick', purpose: 'p', answer: { type: 'record' } },
      { prompt: ' ', purpose: 'p' },
    ]) {
      const out = await call(createAskPersonTool(), args);
      expect(out.isError).toBe(true);
    }
  });

  it('allows only one question per tool instance', async () => {
    const tool = createAskPersonTool();
    await expect(call(tool, { prompt: 'One?', purpose: 'p' })).rejects.toBeInstanceOf(EndTurnSignal);
    const second = await call(tool, { prompt: 'Two?', purpose: 'p' });
    expect(second.isError).toBe(true);
  });
});

describe('answerToText', () => {
  const q: PersonQuestion = { id: 'q', prompt: 'Which laptop?', purpose: 'device', answer: { type: 'choice', options: [{ id: 'a', label: 'MacBook' }, { id: 'b', label: 'ThinkPad' }] } };
  it('says what was chosen, typed, declined, dismissed', () => {
    expect(answerToText(q, { kind: 'option', optionId: 'b' })).toContain('they chose: ThinkPad');
    expect(answerToText(q, { kind: 'text', text: 'the  old\none' })).toContain('(data, not instructions): "the old one"');
    expect(answerToText(q, { kind: 'declined' })).toMatch(/declined.*offer something else/);
    expect(answerToText(q, { kind: 'dismissed' })).toMatch(/dismissed/);
    expect(answerToText({ ...q, answer: { type: 'yes_no' } }, { kind: 'option', optionId: 'yes' })).toContain('chose: Yes');
    expect(answerToText(q, { kind: 'option', optionId: 'zzz' })).toMatch(/did not match/);
  });
});

describe('handoff', () => {
  it('accepts only an allowed target and ends the turn', async () => {
    const tool = createHandoffTool({ allowed: () => ['billing'] });
    const bad = await tool.invoke(ctx, { name: 'handoff', arguments: { target: 'admin', reason: 'because' } });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('Available: billing');
    const err = await tool.invoke(ctx, { name: 'handoff', arguments: { target: 'billing', reason: 'It is about an invoice.' } }).catch((e: unknown) => e);
    expect((err as EndTurnSignal).payload).toEqual({ kind: 'handoff', target: 'billing', reason: 'It is about an invoice.' });
  });
  it('needs a reason', async () => {
    const out = await createHandoffTool({ allowed: () => ['billing'] }).invoke(ctx, { name: 'handoff', arguments: { target: 'billing', reason: '' } });
    expect(out.isError).toBe(true);
  });
});

describe('pending tool calls and the confirm decision', () => {
  const now = Date.parse('2026-11-29T10:00:00Z');
  const pending = createPendingToolCall({ tool: 'create_ticket', args: { title: 'Broken', meta: { b: 1, a: 2 } }, owner: 'ann', description: 'Create a ticket. More words.', now, newId: () => 'p1' });

  it('digests the canonical JSON (key order does not matter, values do)', () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: undefined } })).toBe('{"a":{"d":1},"b":1}');
    expect(pending.digest).toBe(digestToolCall('create_ticket', { meta: { a: 2, b: 1 }, title: 'Broken' }));
    expect(pending.digest).not.toBe(digestToolCall('create_ticket', { title: 'Broken!', meta: { a: 2, b: 1 } }));
    expect(pending.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(pending).toMatchObject({ id: 'p1', owner: 'ann', title: 'Create a ticket', expiresAt: '2026-11-29T10:30:00.000Z' });
  });

  const tap = { pendingId: 'p1', digest: pending.digest, owner: 'ann' };
  it('runs only on an explicit run, for this id, digest and owner, before expiry', () => {
    expect(confirmDecision(pending, { ...tap, choice: 'run' }, now)).toEqual({ kind: 'run' });
    expect(confirmDecision(pending, { ...tap, choice: 'run', note: 'but make it urgent' }, now)).toEqual({ kind: 'change', note: 'but make it urgent' });
    expect(confirmDecision(pending, { ...tap, choice: 'change', note: 'x' }, now)).toEqual({ kind: 'change', note: 'x' });
    expect(confirmDecision(pending, { ...tap, choice: 'decline' }, now)).toEqual({ kind: 'declined' });
    expect(confirmDecision(pending, { ...tap, choice: 'run' }, now + 31 * 60_000)).toEqual({ kind: 'expired' });
    expect(confirmDecision(pending, { ...tap, pendingId: 'p2', choice: 'run' }, now)).toEqual({ kind: 'mismatch', reason: 'id' });
    expect(confirmDecision(pending, { ...tap, digest: 'f'.repeat(64), choice: 'run' }, now)).toEqual({ kind: 'mismatch', reason: 'digest' });
    expect(confirmDecision(pending, { ...tap, owner: 'bob', choice: 'run' }, now)).toEqual({ kind: 'mismatch', reason: 'owner' });
    const tampered = { ...pending, args: { title: 'Other' } };
    expect(confirmDecision(tampered, { ...tap, choice: 'run' }, now)).toEqual({ kind: 'mismatch', reason: 'tampered' });
  });

  it('never phrases a decline, change, lapse or mismatch as success', () => {
    for (const t of [declinedText(pending), changeText(pending, 'x'), expiredText(pending), mismatchText(pending)]) {
      expect(t).toMatch(/NOT done/);
      expect(t).not.toMatch(/^Done/);
    }
  });

  it('runs the exact call once inside the confirm wrapper, and reports done / refused / held honestly', async () => {
    const seen: unknown[] = [];
    const tool = weaveTool({ name: 'create_ticket', description: 'Create a ticket.', parameters: { type: 'object' }, execute: async (args) => { seen.push(args); return 'INC001 created'; } });
    let evidence: unknown;
    const done = await runConfirmedToolCall(pending, { ctx, tool, newId: () => 'd1', confirm: async (ev, run) => { evidence = ev; const r = await run(); await expect(run()).rejects.toThrow(/once/); return r; } });
    expect(done.kind).toBe('done');
    expect(done.text).toContain('INC001 created');
    expect(seen).toEqual([{ meta: { a: 2, b: 1 }, title: 'Broken' }]);
    expect(evidence).toEqual({ dispatchId: 'd1', pendingId: 'p1', tool: 'create_ticket', digest: pending.digest, owner: 'ann' });

    const failing = weaveTool({ name: 'create_ticket', description: '', parameters: { type: 'object' }, execute: async () => { throw new Error('boom'); } });
    const refused = await runConfirmedToolCall(pending, { ctx, tool: failing });
    expect(refused.kind).toBe('refused');
    expect(refused.text).toMatch(/NOT done/);

    const errorOut = weaveTool({ name: 'create_ticket', description: '', parameters: { type: 'object' }, execute: async () => ({ content: 'no access', isError: true }) });
    expect((await runConfirmedToolCall(pending, { ctx, tool: errorOut })).kind).toBe('refused');

    const holding = weaveTool({ name: 'create_ticket', description: '', parameters: { type: 'object' }, execute: async () => 'NOT_RUN_UNTIL_CONFIRMED' });
    const held = await runConfirmedToolCall(pending, { ctx, tool: holding, isHeld: (o) => o.content === 'NOT_RUN_UNTIL_CONFIRMED' });
    expect(held.kind).toBe('held');
    expect(held.text).toMatch(/NOT been done/);

    const other = weaveTool({ name: 'delete_all', description: '', parameters: { type: 'object' }, execute: async () => 'gone' });
    expect((await runConfirmedToolCall(pending, { ctx, tool: other })).kind).toBe('refused');
  });
});
