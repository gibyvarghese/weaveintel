// SPDX-License-Identifier: MIT
// ============================================================================
// Resolving words into one choice of a fixed list
// ============================================================================
//
// Exact by value, label or another name; else a fuzzy match (spelling and shared words) that is exact only when it
// is the single close one. A value outside the list can never come back.

import { resolveOptions, type Resolution, type ResolveOptions } from './types.js';

const tokens = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter((w) => w !== '');

/** One choice of a field. @public */
export interface ChoiceOption {
  readonly value: string;
  readonly label: string;
  readonly synonyms?: readonly string[] | undefined;
}

const plain = (s: string): string => tokens(s).join(' ');

/** Optimal string alignment distance (edits, with a swap of two letters counted as one). */
function editDistance(a: string, b: string): number {
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i === 0 ? j : j === 0 ? i : 0)),
  );
  const at = (i: number, j: number): number => d[i]?.[j] ?? 0;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(at(i - 1, j) + 1, at(i, j - 1) + 1, at(i - 1, j - 1) + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        v = Math.min(v, at(i - 2, j - 2) + 1);
      (d[i] as number[])[j] = v;
    }
  }
  return at(a.length, b.length);
}

/** How alike two plain strings are, 0..1: the better of spelling and shared words. */
function likeness(words: string, name: string): number {
  if (words === '' || name === '') return 0;
  const spelling = 1 - editDistance(words, name) / Math.max(words.length, name.length);
  const a = words.split(' ');
  const b = name.split(' ');
  const near = (x: string, y: string): boolean =>
    x === y || (x.length >= 4 && y.length >= 4 && editDistance(x, y) <= 1);
  const found = a.filter((x) => b.some((y) => near(x, y))).length;
  const covered = b.filter((y) => a.some((x) => near(x, y))).length;
  const shared = found === 0 ? 0 : (found / a.length) * (0.5 + (0.5 * covered) / b.length);
  return Math.max(spelling, shared);
}

/**
 * Turn words into one choice of a field's list.
 *
 * @returns `exact` for the value, label or a synonym, or a single close match; `candidates` when several are close;
 * `none` otherwise.
 * @public
 */
export function resolveChoice(input: {
  readonly words: string;
  readonly options: readonly ChoiceOption[];
  readonly resolveOptions?: Partial<ResolveOptions> | undefined;
}): Resolution {
  const o = resolveOptions(input.resolveOptions);
  const w = plain(input.words);
  if (w === '') return { kind: 'none', reason: 'no words to match' };
  for (const opt of input.options) {
    if (plain(opt.value) === w)
      return { kind: 'exact', value: opt.value, label: opt.label, how: 'matched the value' };
    if (plain(opt.label) === w)
      return { kind: 'exact', value: opt.value, label: opt.label, how: 'matched the label' };
    if ((opt.synonyms ?? []).some((s) => plain(s) === w))
      return {
        kind: 'exact',
        value: opt.value,
        label: opt.label,
        how: 'matched another name for it',
      };
  }
  const scored = input.options
    .map((opt) => ({
      opt,
      score: Math.max(
        ...[opt.label, opt.value, ...(opt.synonyms ?? [])].map((n) => likeness(w, plain(n))),
      ),
    }))
    .filter((x) => x.score >= o.fuzzyMin)
    .sort((a, b) => b.score - a.score);
  if (scored.length === 1) {
    const only = scored[0] as { opt: ChoiceOption };
    return {
      kind: 'exact',
      value: only.opt.value,
      label: only.opt.label,
      how: `closest match to "${input.words.trim()}"`,
    };
  }
  if (scored.length > 1)
    return {
      kind: 'candidates',
      reason: `"${input.words.trim()}" is close to more than one choice`,
      candidates: scored
        .slice(0, o.maxCandidates)
        .map((x) => ({
          value: x.opt.value,
          label: x.opt.label,
          why: `${Math.round(x.score * 100)}% alike`,
        })),
    };
  return {
    kind: 'none',
    reason: `"${input.words.trim()}" is not close to any choice (${input.options
      .map((x) => x.label)
      .slice(0, 12)
      .join(', ')})`,
  };
}
