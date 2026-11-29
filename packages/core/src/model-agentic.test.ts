import { describe, expect, it } from 'vitest';
import { agenticOf, replayableReasoning, splitThinkTags, textOnlyProfile } from './index.js';

describe('the agent part of a model profile', () => {
  it('treats an unknown model as the weakest agent', () => {
    const a = agenticOf(textOnlyProfile());
    expect(a).toMatchObject({ toolCalling: 'prompted', parallelToolCalls: false, structured: 'prompted', reasoningReplay: 'none', toolBudget: 5 });
  });

  it('fills only what is missing', () => {
    const a = agenticOf(textOnlyProfile({ agentic: { toolCalling: 'native', structured: 'json_schema', reasoningControl: 'adaptive', reasoningReplay: 'signed', toolBudget: 30 } }));
    expect(a).toMatchObject({ toolCalling: 'native', structured: 'json_schema', toolBudget: 30, parallelToolCalls: false });
  });
});

describe('which reasoning goes back to the model', () => {
  const parts = [
    { provider: 'anthropic', model: 'm1', kind: 'signed' as const, text: 't', signature: 's' },
    { provider: 'anthropic', kind: 'redacted' as const, data: 'd' },
    { provider: 'google', kind: 'signed' as const, signature: 'g' },
  ];
  it('replays only the same provider and model, and only when signed', () => {
    expect(replayableReasoning(parts, 'anthropic', 'm1', 'signed')).toHaveLength(2);
    expect(replayableReasoning(parts, 'anthropic', 'm2', 'signed')).toEqual([parts[1]]);
    expect(replayableReasoning(parts, 'anthropic', 'm1', 'drop')).toEqual([]);
    expect(replayableReasoning(undefined, 'google', 'x', 'signed')).toEqual([]);
  });
});

describe('inline <think> tags', () => {
  it('removes closed blocks and keeps the thinking apart', () => {
    expect(splitThinkTags('<think>plan it</think>Hello')).toEqual({ text: 'Hello', thinking: 'plan it' });
  });
  it('handles an unclosed block and a stray close tag', () => {
    expect(splitThinkTags('Hi <think>still going')).toEqual({ text: 'Hi', thinking: 'still going' });
    expect(splitThinkTags('started earlier</think>Answer')).toEqual({ text: 'Answer', thinking: 'started earlier' });
  });
  it('leaves plain text alone', () => {
    expect(splitThinkTags('no tags')).toEqual({ text: 'no tags', thinking: '' });
  });
  it('keeps several blocks apart and stays linear on many unclosed tags', () => {
    expect(splitThinkTags('a<think>x</think>b<think>y</think>c')).toEqual({ text: 'abc', thinking: 'x\n\ny' });
    const started = Date.now();
    splitThinkTags('<think>' + '<think>a'.repeat(50_000));
    expect(Date.now() - started).toBeLessThan(500);
  });
});
