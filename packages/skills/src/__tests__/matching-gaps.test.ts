// SPDX-License-Identifier: MIT
// Regression tests for the lexical-scoring gaps found in 0.2.2 (each failed before the fix):
//   1. `examples` were ignored by the scorer; `counterExamples` must lower a skill, never raise it.
//   2. `whenNotToUse` words counted as positive matches.
//   3. the lexical retriever returned zero-relevance skills unless the caller filtered them.
//   4. `createSkillRouter`'s selector could not express clarify (options + question) or stay (continue a run).
import { describe, it, expect } from 'vitest';
import { defineSkill } from '../types.js';
import { semanticScore } from '../matching.js';
import { createSkillRouter, lexicalSkillRetriever, skillCard } from '../retrieval.js';

const bare = defineSkill({ id: 'hw.order', name: 'Order hardware', summary: 'Order equipment from the catalogue.' });

describe('gap 1 — examples are scored; counter-examples penalise', () => {
  it('an example message raises its skill', () => {
    const withExamples = defineSkill({ ...bare, examples: [{ input: 'I need a new laptop and a docking station', output: '' }] });
    const q = 'I need a new laptop and a docking station';
    expect(semanticScore(q, withExamples)).toBeGreaterThan(semanticScore(q, bare) + 0.1);
  });

  it('a counter-example message lowers its skill instead of raising it', () => {
    const base = defineSkill({ ...bare, summary: 'Order a laptop or screen from the catalogue.' });
    const withCounter = defineSkill({ ...base, counterExamples: ['my laptop screen is broken and flickering'] });
    const q = 'my laptop screen is broken and flickering';
    expect(semanticScore(q, withCounter)).toBeLessThan(semanticScore(q, base));
  });

  it('examples reach the embedding card; counter-examples and whenNotToUse do not', () => {
    const s = defineSkill({ ...bare, examples: [{ input: 'order a monitor', output: '' }], counterExamples: ['the monitor is broken'], whenNotToUse: 'repairs' });
    const card = skillCard(s);
    expect(card).toContain('order a monitor');
    expect(card).not.toContain('broken');
    expect(card).not.toContain('repairs');
  });
});

describe('gap 2 — whenNotToUse never raises a skill', () => {
  it('a message that matches only the "when not to use" text does not score higher than without it', () => {
    const knowledge = defineSkill({ id: 'kb', name: 'How-to answers', summary: 'Answer how-to questions from articles.' });
    const withNot = defineSkill({ ...knowledge, whenNotToUse: 'Reporting an outage or a service that is down.' });
    const q = 'report an outage, the service is down';
    expect(semanticScore(q, withNot)).toBeLessThanOrEqual(semanticScore(q, knowledge));
  });
});

describe('gap 3 — the lexical retriever drops zero-relevance skills', () => {
  it('returns nothing for a message that shares no words with any skill, even with priority set', async () => {
    const skills = [
      defineSkill({ id: 'a', name: 'Translate text', summary: 'Translate a document into French.', priority: 5 }),
      defineSkill({ id: 'b', name: 'Summarise text', summary: 'Summarise a long document.' }),
    ];
    expect(await lexicalSkillRetriever().retrieve('zzz qqq banana', skills)).toEqual([]);
    const hit = await lexicalSkillRetriever().retrieve('translate this document', skills);
    expect(hit[0]?.skill.id).toBe('a');
    expect(hit.every((c) => c.score > 0)).toBe(true);
  });
});

describe('gap 4 — the router selector can clarify or stay', () => {
  const skills = [
    defineSkill({ id: 'order', name: 'Order a laptop', summary: 'Order a new laptop.' }),
    defineSkill({ id: 'repair', name: 'Repair a laptop', summary: 'Report a broken laptop for repair.' }),
  ];

  it('clarify with two shortlisted skills returns both options and the question', async () => {
    const router = createSkillRouter({
      retriever: lexicalSkillRetriever(),
      selector: async () => ({ selectedSkillIds: [], outcome: 'clarify', clarifySkillIds: ['order', 'repair'], clarifyQuestion: 'New or repair?' }),
    });
    const r = await router.route('sort out my laptop', skills);
    expect(r.outcome).toBe('clarify');
    expect(r.clarify?.options.map((m) => m.skill.id).sort()).toEqual(['order', 'repair']);
    expect(r.clarify?.question).toBe('New or repair?');
    expect(r.selected).toEqual([]);
  });

  it('clarify naming an invented skill is not a clarify', async () => {
    const router = createSkillRouter({
      retriever: lexicalSkillRetriever(),
      selector: async () => ({ selectedSkillIds: [], outcome: 'clarify', clarifySkillIds: ['order', 'made.up'] }),
    });
    const r = await router.route('sort out my laptop', skills);
    expect(r.outcome).not.toBe('clarify');
  });

  it('stay continues an open run the caller passed; an unknown run id is refused', async () => {
    const stay = createSkillRouter({
      retriever: lexicalSkillRetriever(),
      selector: async (args) => ({ selectedSkillIds: [], outcome: 'stay', stayRunId: args.openRuns?.[0]?.id ?? 'nope' }),
    });
    const r = await stay.route('the 16 inch laptop one', skills, { openRuns: [{ id: 'run-1', skillId: 'order' }] });
    expect(r.outcome).toBe('stay');
    expect(r.stay).toEqual({ runId: 'run-1', skillId: 'order' });
    const none = await stay.route('the 16 inch laptop one', skills);
    expect(none.outcome).toBe('none');
  });

  it('an old-style selector still works and gets a code-computed confidence', async () => {
    const router = createSkillRouter({ retriever: lexicalSkillRetriever(), selector: async () => ({ selectedSkillIds: ['repair'], confidence: 0.99 }) });
    const r = await router.route('report a broken laptop for repair', skills);
    expect(r.outcome).toBe('selected');
    expect(r.selected.map((m) => m.skill.id)).toEqual(['repair']);
    expect(['high', 'medium', 'low']).toContain(r.confidence);
  });
});
