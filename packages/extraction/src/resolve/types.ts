// SPDX-License-Identifier: MIT
// ============================================================================
// Resolving values — the shared shapes and thresholds
// ============================================================================
//
// A resolver turns a person's words into one exact value, a short list for the person to pick from, or nothing.
// It never invents a value: dates are computed from the clock and zone it is given, records come only from rows a
// port returned, choices only from the list it was given. Confidence comes from counts and score gaps, never from
// what a model says about itself.

/** One value offered to the person, with why it fits. @public */
export interface ResolutionCandidate {
  readonly value: string;
  readonly label: string;
  readonly why: string;
}

/**
 * What every resolver answers.
 *  - `exact`: one value, the words it reads as (`label`, for saying back to the person) and how it was matched;
 *  - `candidates`: two or more values for the person to pick from — never picked silently;
 *  - `none`: nothing, and why, so the caller asks rather than guesses.
 * @public
 */
export type Resolution =
  | {
      readonly kind: 'exact';
      readonly value: string;
      readonly label: string;
      readonly how: string;
      readonly table?: string | undefined;
    }
  | {
      readonly kind: 'candidates';
      readonly candidates: readonly ResolutionCandidate[];
      readonly reason: string;
      readonly table?: string | undefined;
    }
  | { readonly kind: 'none'; readonly reason: string };

/** The thresholds the resolvers decide by. Pass them as configuration; these are only the defaults. @public */
export interface ResolveOptions {
  /** A date or time further than this many days from now is refused (a mis-read year, a typo). */
  readonly windowDays: number;
  /** The most candidates offered. */
  readonly maxCandidates: number;
  /** How many rows each search port is asked for. */
  readonly searchK: number;
  /** The reciprocal-rank constant: a row contributes 1/(k + rank) per list. A small k makes rank 1 count. */
  readonly rrfK: number;
  /** The fused score (0..1) the top row must lead the second by to be exact. */
  readonly minGap: number;
  /** A row is a plausible candidate when its fused score is at least this share of the top row's. */
  readonly plausibleRatio: number;
  /** Two port scores this close (as a share of the higher) are a tie and share a rank. */
  readonly tieTolerance: number;
  /** The similarity (0..1) a choice must reach to be a fuzzy match. */
  readonly fuzzyMin: number;
}

/** @public */
export const RESOLVE_DEFAULTS: ResolveOptions = {
  windowDays: 366,
  maxCandidates: 4,
  searchK: 8,
  rrfK: 2,
  minGap: 0.2,
  plausibleRatio: 0.5,
  tieTolerance: 0.03,
  fuzzyMin: 0.7,
};

/** @internal */
export const resolveOptions = (o?: Partial<ResolveOptions>): ResolveOptions => ({
  ...RESOLVE_DEFAULTS,
  ...(o ?? {}),
});
