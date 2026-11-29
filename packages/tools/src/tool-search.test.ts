/**
 * Deferred tools and tool search: an agent with hundreds of allowed tools is offered `find_tools`, which loads only
 * matching ALLOWED tools for the next step. Ported from a host prototype's tool-belt tests.
 */
import { describe, expect, it } from 'vitest';
import { weaveContext, weaveToolRegistry, type Tool, type ToolRegistry } from '@weaveintel/core';
import {
  DEFAULT_DIRECT_TOOL_LIMIT,
  FIND_TOOLS,
  createDeferredToolRegistry,
  fuseToolRankings,
  rankTools,
  toolSearchTokens,
} from './tool-search.js';

const tool = (name: string, description: string, params: string[] = []): Tool => ({
  schema: {
    name,
    description,
    parameters: { type: 'object', properties: Object.fromEntries(params.map((p) => [p, { type: 'string' }])) },
    riskLevel: 'read-only',
  },
  invoke: async () => ({ content: `${name} ran` }),
});

const getCase = tool('cases__get_case', 'Read one support case by its id.', ['case_id']);
const listCases = tool('cases__list_cases', 'List support cases matching a query.', ['query']);
const closeCase = tool('cases__close_case', 'Close a support case with a note.', ['case_id', 'note']);
const fillers = Array.from({ length: 20 }, (_, i) => tool(`misc__filler_${i}`, `Report widget statistic number ${i}.`));
const outsider = tool('secret__erase_everything', 'Erase every support case and close every account.');

const registryOf = (tools: readonly Tool[]): ToolRegistry => {
  const r = weaveToolRegistry();
  for (const t of tools) r.register(t);
  return r;
};
const ctx = () => weaveContext({ tenantId: 't1', userId: 'u1' });
const call = (r: ToolRegistry, name: string, args: Record<string, unknown>) => r.get(name)!.invoke(ctx(), { name, arguments: args });
const names = (r: ToolRegistry) => r.list().map((t) => t.schema.name);
const allowed = [getCase, listCases, closeCase, ...fillers];

describe('createDeferredToolRegistry: direct or find_tools', () => {
  it(`offers up to the limit (${DEFAULT_DIRECT_TOOL_LIMIT}) directly, and find_tools alone beyond it`, () => {
    const exact = createDeferredToolRegistry(registryOf(fillers.slice(0, DEFAULT_DIRECT_TOOL_LIMIT)));
    expect(exact.deferring).toBe(false);
    expect(names(exact)).toHaveLength(DEFAULT_DIRECT_TOOL_LIMIT);
    expect(exact.get(FIND_TOOLS)).toBeUndefined();

    const big = createDeferredToolRegistry(registryOf(allowed));
    expect(big.deferring).toBe(true);
    expect(names(big)).toEqual([FIND_TOOLS]);
    expect(big.toDefinitions().map((d) => d.name)).toEqual([FIND_TOOLS]);
    // A deferred tool cannot be called before a search loads it.
    expect(big.get('cases__close_case')).toBeUndefined();
  });

  it('honours a custom limit and always-loaded tools; unknown always-loaded names are ignored', () => {
    const r = createDeferredToolRegistry(registryOf(allowed), { directLimit: 2, alwaysLoaded: ['cases__get_case', 'secret__erase_everything'] });
    expect(names(r)).toEqual([FIND_TOOLS, 'cases__get_case']);
    expect(r.get('secret__erase_everything')).toBeUndefined();
  });

  it('find_tools finds allowed tools only; a found tool becomes callable and offered', async () => {
    const inner = registryOf(allowed);
    const r = createDeferredToolRegistry(inner);
    // The outsider is in neither registry's searched set, even after a matching query.
    inner.register(outsider); // added after wrapping: never searched
    const erase = await call(r, FIND_TOOLS, { query: 'erase every account' });
    expect(erase.content).not.toContain('erase_everything');
    expect(r.get('secret__erase_everything')).toBeUndefined();

    const found = await call(r, FIND_TOOLS, { query: 'close a support case', limit: 3 });
    expect(found.content).toContain('cases__close_case: Close a support case with a note.');
    const foundNames = found.metadata!['found'] as string[];
    expect(foundNames[0]).toBe('cases__close_case');
    expect(foundNames.length).toBeLessThanOrEqual(3);
    expect(r.get('cases__close_case')).toBeDefined();
    expect(r.toDefinitions().map((d) => d.name)).toContain('cases__close_case');
    expect(r.get('misc__filler_3')).toBeUndefined();
    expect((await call(r, 'cases__close_case', {})).content).toBe('cases__close_case ran');
    for (const n of names(r)) expect([FIND_TOOLS, ...allowed.map((t) => t.schema.name)]).toContain(n);
    expect(r.deferredNames()).toContain('misc__filler_3');
    expect(r.deferredNames()).not.toContain('cases__close_case');
  });

  it('a query that matches nothing loads nothing; an empty query is a recoverable error', async () => {
    const r = createDeferredToolRegistry(registryOf(allowed));
    const none = await call(r, FIND_TOOLS, { query: 'zebra xylophone' });
    expect(none.metadata!['found']).toEqual([]);
    expect(names(r)).toEqual([FIND_TOOLS]);
    const empty = await call(r, FIND_TOOLS, { query: '  ' });
    expect(empty.isError).toBe(true);
  });

  it('caps the limit at maxFindLimit', async () => {
    const r = createDeferredToolRegistry(registryOf(allowed), { maxFindLimit: 2 });
    const out = await call(r, FIND_TOOLS, { query: 'report widget statistic', limit: 50 });
    expect(out.metadata!['found']).toHaveLength(2);
  });

  it('matches parameter names, not only names and descriptions', async () => {
    const withParam = tool('misc__lookup', 'Look something up.', ['invoice_number']);
    const r = createDeferredToolRegistry(registryOf([...allowed, withParam]));
    const out = await call(r, FIND_TOOLS, { query: 'invoice', limit: 1 });
    expect(out.metadata!['found']).toEqual(['misc__lookup']);
  });

  it('tools registered on the deferred registry are the host\'s own and always offered', () => {
    const r = createDeferredToolRegistry(registryOf(allowed));
    r.register(tool('ask_person', 'Ask the person a question.'));
    expect(names(r)).toEqual([FIND_TOOLS, 'ask_person']);
  });
});

describe('rankTools: meaning fused with words', () => {
  it('uses an injected embedder (RRF) and still never leaves the list', async () => {
    const embed = async (texts: readonly string[]) => texts.map((t) => [/close|shut|wrap/i.test(t) ? 1 : 0, /erase/i.test(t) ? 5 : 0.01]);
    const r = createDeferredToolRegistry(registryOf(allowed), { embed });
    const out = await call(r, FIND_TOOLS, { query: 'wrap up this ticket', limit: 1 });
    expect(out.metadata!['found']).toEqual(['cases__close_case']);
    // Without the embedder, the words alone do not find it.
    const lexical = await rankTools('wrap up this ticket', allowed);
    expect(lexical).toEqual([]);
  });

  it('falls back to words when the embedder throws', async () => {
    const embed = async () => {
      throw new Error('embedder down');
    };
    const found = await rankTools('close a support case', allowed, { embed, limit: 1 });
    expect(found.map((t) => t.schema.name)).toEqual(['cases__close_case']);
  });

  it('embeds the tool cards once per registry, the query each search', async () => {
    const seen: number[] = [];
    const embed = async (texts: readonly string[]) => {
      seen.push(texts.length);
      return texts.map(() => [1, 0]);
    };
    const r = createDeferredToolRegistry(registryOf(allowed), { embed });
    await r.find('close case');
    await r.find('list cases');
    expect(seen).toEqual([allowed.length, 1, 1]);
  });

  it('fuses rankings by reciprocal rank', () => {
    expect(fuseToolRankings([['a', 'b', 'c'], ['b', 'c', 'a']])).toEqual(['b', 'a', 'c']);
    expect(fuseToolRankings([['a'], []])).toEqual(['a']);
  });

  it('tokenises snake, camel and dotted names and meets word forms', () => {
    expect(toolSearchTokens('closeCase cases.get_case')).toEqual(['clos', 'cas', 'cas', 'get', 'cas']);
    expect(toolSearchTokens('closing')).toEqual(toolSearchTokens('close'));
    expect(toolSearchTokens('closed')).toEqual(toolSearchTokens('closes'));
  });
});
