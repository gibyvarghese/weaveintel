/**
 * @weaveintel/tools — Deferred tools and tool search
 *
 * An agent with hundreds of allowed tools (a connector pack with 400–800 operations) cannot be handed every
 * definition: the prompt grows, and the model chooses worse. This module wraps a registry of ALLOWED tools:
 *
 *  - Up to `directLimit` tools, every allowed tool is offered directly (nothing changes).
 *  - Beyond that, only `find_tools({ query, limit? })` is offered, plus any tools you name as always loaded.
 *    `find_tools` ranks the allowed tools for the query and LOADS the matches: they appear in this registry's
 *    `list()` / `toDefinitions()` / `get()` for the model's next step.
 *
 * Ranking is lexical over each tool's name, description and parameter names; with an injected `embed`, it is fused
 * by rank (reciprocal rank fusion) with a meaning search. Only the allowed set is ever searched, so a tool outside it
 * can never be found, loaded or called through this registry.
 *
 * This is the same shape as Claude's tool search: deferred tools, one search tool that loads matching definitions on
 * demand, never a tool outside the allowed set.
 */

import type { JsonSchema, Tool, ToolInput, ToolOutput, ToolRegistry } from '@weaveintel/core';

/** The name of the search tool a deferred registry offers. */
export const FIND_TOOLS = 'find_tools';

/** Default number of tools offered directly before the registry defers them behind `find_tools`. */
export const DEFAULT_DIRECT_TOOL_LIMIT = 15;

/** Embeds texts into vectors (one per text, same order). Used for the optional meaning search. */
export type ToolEmbedFn = (texts: readonly string[]) => Promise<readonly (readonly number[])[]>;

export interface RankToolsOptions {
  /** How many tools to return at most (default 5). */
  limit?: number;
  /** Optional embedder; when absent, or when it throws, ranking is lexical alone. */
  embed?: ToolEmbedFn;
  /** RRF constant (default 60). */
  rrfK?: number;
}

// ─── Lexical ranking ─────────────────────────────────────────

const STOP = new Set([
  'a', 'an', 'the', 'to', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'by', 'from', 'at', 'as', 'is', 'it', 'be',
  'this', 'that', 'my', 'me', 'i', 'we', 'our', 'you', 'your', 'some', 'please', 'want', 'need', 'can', 'do',
]);

/** Lower-case word stems of a text: snake_case, kebab-case, dotted and camelCase are split into words. */
export function toolSearchTokens(text: string): string[] {
  const words = text
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 0 && !STOP.has(w));
  return words.map(stem);
}

/** A light suffix stripper, so "close", "closes", "closed" and "closing" meet. Not a linguistic stemmer. */
function stem(w: string): string {
  let s = w;
  if (s.length > 5 && s.endsWith('ing')) s = s.slice(0, -3);
  else if (s.length > 4 && s.endsWith('ed')) s = s.slice(0, -2);
  else if (s.length > 4 && s.endsWith('es')) s = s.slice(0, -2);
  else if (s.length > 3 && s.endsWith('s') && !s.endsWith('ss')) s = s.slice(0, -1);
  if (s.length > 3 && s.endsWith('e')) s = s.slice(0, -1);
  return s;
}

function parameterNames(parameters: JsonSchema | undefined): string[] {
  const props = parameters?.properties;
  return props ? Object.keys(props) : [];
}

interface Card {
  readonly name: string;
  readonly nameTokens: ReadonlySet<string>;
  readonly paramTokens: ReadonlySet<string>;
  readonly descTokens: ReadonlySet<string>;
  readonly text: string;
}

function cardOf(tool: Tool): Card {
  const params = parameterNames(tool.schema.parameters);
  return {
    name: tool.schema.name,
    nameTokens: new Set(toolSearchTokens(tool.schema.name)),
    paramTokens: new Set(params.flatMap(toolSearchTokens)),
    descTokens: new Set(toolSearchTokens(tool.schema.description ?? '')),
    text: `${tool.schema.name}: ${tool.schema.description ?? ''}${params.length > 0 ? ` (inputs: ${params.join(', ')})` : ''}`,
  };
}

/** Names ranked by lexical score; a tool sharing no word with the query is not a match (not a low rank). */
function lexicalRanking(query: string, cards: readonly Card[]): string[] {
  const q = [...new Set(toolSearchTokens(query))];
  if (q.length === 0) return [];
  const n = cards.length;
  const df = new Map<string, number>();
  for (const term of q) {
    let count = 0;
    for (const c of cards) if (c.nameTokens.has(term) || c.paramTokens.has(term) || c.descTokens.has(term)) count++;
    df.set(term, count);
  }
  const scored: { name: string; score: number; i: number }[] = [];
  cards.forEach((c, i) => {
    let score = 0;
    for (const term of q) {
      const d = df.get(term) ?? 0;
      if (d === 0) continue;
      const idf = Math.log(1 + n / d);
      if (c.nameTokens.has(term)) score += 3 * idf;
      if (c.paramTokens.has(term)) score += 2 * idf;
      if (c.descTokens.has(term)) score += 1 * idf;
    }
    if (score > 0) scored.push({ name: c.name, score, i });
  });
  scored.sort((a, b) => b.score - a.score || a.i - b.i);
  return scored.map((s) => s.name);
}

function cosine(a: readonly number[], b: readonly number[]): number {
  let dot = 0;
  let na = 0;
  let nb = 0;
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const x = a[i] ?? 0;
    const y = b[i] ?? 0;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  return na === 0 || nb === 0 ? 0 : dot / (Math.sqrt(na) * Math.sqrt(nb));
}

/** Reciprocal rank fusion of ranked name lists: score = Σ 1 / (k + rank). Ties keep the first list's order. */
export function fuseToolRankings(lists: readonly (readonly string[])[], k = 60): string[] {
  const score = new Map<string, number>();
  const first = new Map<string, number>();
  let order = 0;
  for (const list of lists) {
    list.forEach((name, rank) => {
      score.set(name, (score.get(name) ?? 0) + 1 / (k + rank + 1));
      if (!first.has(name)) first.set(name, order++);
    });
  }
  return [...score.keys()].sort((a, b) => (score.get(b)! - score.get(a)!) || (first.get(a)! - first.get(b)!));
}

/** Card embeddings are computed once per tool list; the cache is dropped when the embedder fails. */
type CardVectorCache = WeakMap<readonly Card[], Promise<readonly (readonly number[])[]>>;

async function meaningRanking(
  query: string,
  cards: readonly Card[],
  embed: ToolEmbedFn,
  cache: CardVectorCache,
): Promise<string[]> {
  let vectors = cache.get(cards);
  if (!vectors) {
    vectors = embed(cards.map((c) => c.text));
    cache.set(cards, vectors);
  }
  let cardVectors: readonly (readonly number[])[];
  try {
    cardVectors = await vectors;
  } catch (err) {
    cache.delete(cards);
    throw err;
  }
  const [qv] = await embed([query]);
  if (!qv || cardVectors.length !== cards.length) return [];
  return cards
    .map((c, i) => ({ name: c.name, sim: cosine(qv, cardVectors[i] ?? []), i }))
    .filter((s) => s.sim > 0)
    .sort((a, b) => b.sim - a.sim || a.i - b.i)
    .map((s) => s.name);
}

/**
 * Rank `tools` for a query. Only `tools` is searched, so nothing outside it can be returned. Lexical over name,
 * description and parameter names; fused by rank (RRF) with a meaning search when `embed` is given. If the embedder
 * throws, the lexical ranking is used alone.
 */
export async function rankTools(query: string, tools: readonly Tool[], opts: RankToolsOptions = {}): Promise<Tool[]> {
  return rankCards(query, tools, tools.map(cardOf), opts, new WeakMap());
}

async function rankCards(
  query: string,
  tools: readonly Tool[],
  cards: readonly Card[],
  opts: RankToolsOptions,
  cache: CardVectorCache,
): Promise<Tool[]> {
  const limit = Math.max(1, opts.limit ?? 5);
  if (query.trim() === '' || tools.length === 0) return [];
  const worded = lexicalRanking(query, cards);
  let meant: string[] = [];
  if (opts.embed) {
    try {
      meant = await meaningRanking(query, cards, opts.embed, cache);
    } catch {
      meant = [];
    }
  }
  const names = meant.length > 0 ? fuseToolRankings([meant, worded], opts.rrfK) : worded;
  const byName = new Map(tools.map((t) => [t.schema.name, t]));
  return names.map((n) => byName.get(n)).filter((t): t is Tool => t !== undefined).slice(0, limit);
}

// ─── The deferred registry ───────────────────────────────────

export interface DeferredToolRegistryOptions {
  /** Offer every allowed tool directly while there are at most this many (default {@link DEFAULT_DIRECT_TOOL_LIMIT}). */
  directLimit?: number;
  /** Names of allowed tools that are always offered, even when the rest are deferred. Unknown names are ignored. */
  alwaysLoaded?: readonly string[];
  /** Optional embedder for the meaning half of the search. */
  embed?: ToolEmbedFn;
  /** Results per search when the model gives no `limit` (default 5). */
  defaultFindLimit?: number;
  /** The most results one search may return (default 10). */
  maxFindLimit?: number;
  /** Description of the search tool, if you want your own words. */
  findToolDescription?: string;
}

/** A registry that offers allowed tools directly, or defers them behind `find_tools`. */
export interface DeferredToolRegistry extends ToolRegistry {
  /** True when the allowed tools exceed the direct limit and `find_tools` is offered. */
  readonly deferring: boolean;
  /** Names of allowed tools that are offered now (including found ones; not `find_tools` itself). */
  loadedNames(): string[];
  /** Names of allowed tools not yet loaded. */
  deferredNames(): string[];
  /** Search the allowed tools and load the matches (what `find_tools` does). */
  find(query: string, limit?: number): Promise<Tool[]>;
}

const oneLine = (s: string): string => {
  const flat = s.replace(/\s+/g, ' ').trim();
  const dot = flat.indexOf('. ');
  return (dot > 0 ? flat.slice(0, dot + 1) : flat).slice(0, 200);
};

/**
 * Wrap a registry of ALLOWED tools. The allowed set is taken from `allowed.list()` now; tools added to `allowed`
 * later are not searched (compose the allowed set first). Tools you `register()` on the returned registry are
 * yours: they are offered directly and never deferred.
 *
 * `get(name)` answers only for tools that are offered (direct, always loaded, found, or registered here), so a
 * deferred tool cannot be called until a search has loaded it.
 */
export function createDeferredToolRegistry(
  allowed: ToolRegistry,
  opts: DeferredToolRegistryOptions = {},
): DeferredToolRegistry {
  const directLimit = opts.directLimit ?? DEFAULT_DIRECT_TOOL_LIMIT;
  const defaultLimit = opts.defaultFindLimit ?? 5;
  const maxLimit = Math.max(1, opts.maxFindLimit ?? 10);
  const pool = allowed.list().filter((t) => t.schema.name !== FIND_TOOLS);
  const poolByName = new Map(pool.map((t) => [t.schema.name, t]));
  const cards = pool.map(cardOf);
  const cache: CardVectorCache = new WeakMap();
  const deferring = pool.length > directLimit;

  /** Offered tools, in the order they became available. */
  const offered = new Map<string, Tool>();
  const own = new Map<string, Tool>();

  const find = async (query: string, limit?: number): Promise<Tool[]> => {
    const n = Math.max(1, Math.min(maxLimit, Number.isInteger(limit) ? Number(limit) : defaultLimit));
    const found = await rankCards(query, pool, cards, { limit: n, ...(opts.embed ? { embed: opts.embed } : {}) }, cache);
    for (const t of found) if (!offered.has(t.schema.name)) offered.set(t.schema.name, t);
    return found;
  };

  const findTool: Tool = {
    schema: {
      name: FIND_TOOLS,
      description:
        opts.findToolDescription ??
        'Find the tools you can use for a task. Say what you want to do in a few words; the matching tools become available for your next step.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', maxLength: 300, description: 'What you want to do, in a few words.' },
          limit: { type: 'integer', minimum: 1, maximum: maxLimit, description: 'How many tools to find at most.' },
        },
        required: ['query'],
        additionalProperties: false,
      },
      riskLevel: 'read-only',
    },
    async invoke(_ctx, input: ToolInput): Promise<ToolOutput> {
      const args = input.arguments ?? {};
      const query = typeof args['query'] === 'string' ? args['query'] : '';
      if (query.trim() === '') return { content: 'Say in a few words what you want to do.', isError: true, metadata: { found: [] } };
      const found = await find(query, typeof args['limit'] === 'number' ? args['limit'] : undefined);
      if (found.length === 0) return { content: 'No tool matches that. Try other words.', metadata: { found: [] } };
      return {
        content: `These tools are now available:\n${found.map((t) => `- ${t.schema.name}: ${oneLine(t.schema.description ?? '')}`).join('\n')}`,
        metadata: { found: found.map((t) => t.schema.name) },
      };
    },
  };

  if (!deferring) {
    for (const t of pool) offered.set(t.schema.name, t);
  } else {
    for (const name of opts.alwaysLoaded ?? []) {
      const t = poolByName.get(name);
      if (t) offered.set(name, t);
    }
  }

  const current = (): Tool[] => [...(deferring ? [findTool] : []), ...offered.values(), ...own.values()];

  return {
    deferring,
    register(tool: Tool): void {
      own.set(tool.schema.name, tool);
    },
    unregister(name: string): void {
      own.delete(name);
      offered.delete(name);
    },
    get(name: string): Tool | undefined {
      if (deferring && name === FIND_TOOLS) return findTool;
      return own.get(name) ?? offered.get(name);
    },
    list: current,
    listByTag(tag: string): Tool[] {
      return current().filter((t) => t.schema.tags?.includes(tag));
    },
    toDefinitions() {
      return current().map((t) => ({ name: t.schema.name, description: t.schema.description, parameters: t.schema.parameters }));
    },
    loadedNames: () => [...offered.keys()],
    deferredNames: () => pool.map((t) => t.schema.name).filter((n) => !offered.has(n)),
    find,
  };
}
