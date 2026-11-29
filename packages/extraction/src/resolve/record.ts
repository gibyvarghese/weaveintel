// SPDX-License-Identifier: MIT
// ============================================================================
// Resolving words into one record, read as the person
// ============================================================================
//
// Everything is read through ports the host binds AS THE PERSON: an exact id/number lookup, a meaning search (a
// vector index, which may be unavailable) and a word search. An id in the words short-circuits; otherwise the two
// searches are fused by reciprocal rank. Confidence comes from counts and score gaps, never from a model's words,
// and a value no port returned can never come back.

import { resolveOptions, type Resolution, type ResolveOptions } from './types.js';

/** A row a port returned: its id, the words it is known by, and (optionally) the port's own score. @public */
export interface RecordHit {
  readonly id: string;
  readonly label: string;
  /** Higher is better; only compared within one port's answer. Absent: the port's order is the ranking. */
  readonly score?: number | undefined;
  /** A short line that tells two rows apart ("assigned to Mere, Wellington"). */
  readonly detail?: string | undefined;
}

/**
 * How records are read. EVERY port reads AS THE PERSON: a row they may not open is never returned. @public
 */
export interface RecordPorts {
  /** Rows whose id, number or tag is exactly `words` (one token: `INC0012345`, an asset tag, a uuid). */
  readonly exactLookup: (table: string, words: string) => Promise<readonly RecordHit[]>;
  /** The nearest rows by meaning (the principal-sealed vector index). Absent, throwing or `undefined`: unavailable. */
  readonly meaningSearch?:
    | ((table: string, words: string, k: number) => Promise<readonly RecordHit[] | undefined>)
    | undefined;
  /** Rows by their words (title, number, description). */
  readonly lexicalSearch: (
    table: string,
    words: string,
    k: number,
  ) => Promise<readonly RecordHit[]>;
  /** Is this row the person's own (assigned to, owned by, raised for them)? Needed for "my laptop". */
  readonly belongsTo?: ((row: RecordHit, person: string) => Promise<boolean> | boolean) | undefined;
}

/** What `resolveRecord` is given. @public */
export interface RecordInput {
  readonly words: string;
  readonly table: string;
  readonly ports: RecordPorts;
  /** The person, for "my …" (their id as `belongsTo` understands it). */
  readonly context?: { readonly person?: string | undefined } | undefined;
  readonly options?: Partial<ResolveOptions> | undefined;
}

const UUID_TOKEN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** A record number or tag: letters then digits (INC0012345, RITM0010001, LAP-00042, AST1234). */
const NUMBER_TOKEN = /\b[A-Z]{2,8}-?\d{3,12}\b/gi;
const POSSESSIVE = /\b(my|mine|our|ours|of mine|assigned to me|i own|i have)\b/i;
const STOP = new Set([
  'the',
  'a',
  'an',
  'my',
  'mine',
  'our',
  'ours',
  'of',
  'for',
  'to',
  'in',
  'on',
  'at',
  'with',
  'and',
  'or',
  'is',
  'it',
  'this',
  'that',
  'me',
  'i',
  'have',
  'own',
  'assigned',
  'one',
  'record',
  'please',
  'from',
  'by',
]);

/** The id-shaped tokens in some words. @public */
export function idTokens(words: string): string[] {
  return [...new Set([...(words.match(UUID_TOKEN) ?? []), ...(words.match(NUMBER_TOKEN) ?? [])])];
}

const stem = (w: string): string =>
  w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter((w) => w !== '');
const significant = (s: string): string[] =>
  tokens(s)
    .filter((w) => !STOP.has(w))
    .map(stem);

/** Does the label share a significant word with the phrase? */
function sharesWord(label: string, phrase: string): boolean {
  const l = significant(label);
  return significant(phrase).some((w) =>
    l.some((x) => x === w || (w.length >= 4 && x.startsWith(w))),
  );
}

/** Competition ranks (1, 2, 2, 4) by the port's score, scores within the tie tolerance sharing a rank; else by order. */
function ranks(hits: readonly RecordHit[], tie: number): Map<string, number> {
  const out = new Map<string, number>();
  const scored = hits.every((h) => typeof h.score === 'number' && Number.isFinite(h.score));
  const order = scored ? [...hits].sort((a, b) => (b.score ?? 0) - (a.score ?? 0)) : [...hits];
  let leader: number | undefined;
  let rank = 0;
  order.forEach((h, i) => {
    if (out.has(h.id)) return;
    const s = h.score ?? 0;
    if (!scored || leader === undefined || s < leader - Math.abs(leader) * tie) {
      rank = i + 1;
      leader = s;
    }
    out.set(h.id, rank);
  });
  return out;
}

interface Fused {
  readonly row: RecordHit;
  readonly score: number;
  readonly ranks: ReadonlyArray<{ readonly list: string; readonly rank: number }>;
}

/** Reciprocal-rank fusion, normalised so a row ranked first in every list scores 1. */
function fuse(
  lists: ReadonlyArray<{ readonly name: string; readonly hits: readonly RecordHit[] }>,
  o: ResolveOptions,
): Fused[] {
  const rows = new Map<string, RecordHit>();
  const sum = new Map<string, number>();
  const where = new Map<string, Array<{ list: string; rank: number }>>();
  for (const l of lists) {
    const r = ranks(l.hits, o.tieTolerance);
    for (const h of l.hits) {
      const rank = r.get(h.id);
      if (rank === undefined || where.get(h.id)?.some((w) => w.list === l.name)) continue;
      if (!rows.has(h.id)) rows.set(h.id, h);
      sum.set(h.id, (sum.get(h.id) ?? 0) + 1 / (o.rrfK + rank));
      where.set(h.id, [...(where.get(h.id) ?? []), { list: l.name, rank }]);
    }
  }
  const best = lists.length / (o.rrfK + 1);
  return [...rows.values()]
    .map((row) => ({ row, score: (sum.get(row.id) ?? 0) / best, ranks: where.get(row.id) ?? [] }))
    .sort((a, b) => b.score - a.score);
}

const ordinal = (n: number): string =>
  `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;

function whyOf(f: Fused, phrase: string, extra?: string): string {
  const parts = f.ranks.map((r) => `${ordinal(r.rank)} by ${r.list}`);
  const words = sharesWord(f.row.label, phrase) ? 'shares your words' : 'close in meaning only';
  return [extra, words, parts.join(', '), f.row.detail]
    .filter((x) => x !== undefined && x !== '')
    .join('; ');
}

/**
 * Turn words into one record of a table, read as the person.
 *
 * @returns `exact` only for a row a port returned that is clearly the one meant; `candidates` (each with why) when
 * several fit or the person's own rows tie; `none` when nothing they can see matches.
 * @public
 */
export async function resolveRecord(input: RecordInput): Promise<Resolution> {
  const o = resolveOptions(input.options);
  const { table, ports } = input;
  const words = input.words.trim();
  if (words === '') return { kind: 'none', reason: 'no words to look for' };
  const toCandidate = (
    h: RecordHit,
    why: string,
  ): { value: string; label: string; why: string } => ({ value: h.id, label: h.label, why });

  // 1. An id or number in the words short-circuits to an exact lookup.
  for (const token of idTokens(words)) {
    const hits = await ports.exactLookup(table, token).catch(() => [] as RecordHit[]);
    const t = token.toLowerCase();
    const matching = hits.filter(
      (h) =>
        h.id.toLowerCase() === t ||
        tokens(h.label).includes(t) ||
        h.label.toLowerCase().includes(t),
    );
    if (matching.length === 1) {
      const h = matching[0] as RecordHit;
      return {
        kind: 'exact',
        value: h.id,
        label: h.label,
        how: `matched the number ${token}`,
        table,
      };
    }
    if (matching.length > 1)
      return {
        kind: 'candidates',
        table,
        reason: `more than one record carries ${token}`,
        candidates: matching
          .slice(0, o.maxCandidates)
          .map((h) =>
            toCandidate(h, `carries ${token}${h.detail === undefined ? '' : `; ${h.detail}`}`),
          ),
      };
  }

  // 2. Hybrid: meaning and words, fused by rank.
  const possessive = POSSESSIVE.test(words);
  const query =
    words.replace(new RegExp(POSSESSIVE.source, 'gi'), ' ').replace(/\s+/g, ' ').trim() || words;
  const lists: Array<{ name: string; hits: readonly RecordHit[] }> = [];
  if (ports.meaningSearch !== undefined) {
    const m = await ports.meaningSearch(table, query, o.searchK).catch(() => undefined);
    if (m !== undefined) lists.push({ name: 'meaning', hits: m });
  }
  const lexical = await ports.lexicalSearch(table, query, o.searchK).catch(() => undefined);
  if (lexical !== undefined) lists.push({ name: 'words', hits: lexical });
  if (lists.length === 0) return { kind: 'none', reason: 'the search could not be run just now' };
  const fused = fuse(lists, o);
  if (fused.length === 0)
    return { kind: 'none', reason: `nothing the person can see in ${table} matches "${words}"` };
  const top = fused[0] as Fused;
  const second = fused[1];
  const plausible = fused
    .filter((f) => f.score >= top.score * o.plausibleRatio)
    .slice(0, o.maxCandidates);

  // 3. "My laptop": the person's own rows decide, and two of theirs are never picked between silently.
  const person = input.context?.person;
  if (possessive && person !== undefined && person !== '' && ports.belongsTo !== undefined) {
    const own: Fused[] = [];
    for (const f of fused) if (await ports.belongsTo(f.row, person)) own.push(f);
    if (own.length === 1) {
      const f = own[0] as Fused;
      return {
        kind: 'exact',
        value: f.row.id,
        label: f.row.label,
        how: `the only one of yours that matches "${query}"`,
        table,
      };
    }
    if (own.length > 1)
      return {
        kind: 'candidates',
        table,
        reason: `more than one of the person's own records matches "${query}"`,
        candidates: own
          .slice(0, o.maxCandidates)
          .map((f) => toCandidate(f.row, whyOf(f, query, 'yours'))),
      };
    return {
      kind: 'candidates',
      table,
      reason: `none of the matches for "${query}" is the person's own`,
      candidates: plausible.map((f) => toCandidate(f.row, whyOf(f, query, 'not yours'))),
    };
  }

  // 4. Exact only when clearly ahead AND it shares a word with what was said.
  const clear = second === undefined || top.score - second.score >= o.minGap;
  if (clear && sharesWord(top.row.label, query)) {
    return {
      kind: 'exact',
      value: top.row.id,
      label: top.row.label,
      how:
        fused.length === 1
          ? `the only match for "${query}"`
          : `the clear best match for "${query}" (${whyOf(top, query)})`,
      table,
    };
  }
  return {
    kind: 'candidates',
    table,
    reason: clear
      ? `the best match for "${query}" shares none of its words`
      : `several records match "${query}" about as well`,
    candidates: plausible.map((f) => toCandidate(f.row, whyOf(f, query))),
  };
}
