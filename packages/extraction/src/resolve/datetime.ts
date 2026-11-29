// SPDX-License-Identifier: MIT
// ============================================================================
// Resolving a date or time phrase into an exact instant (or day) in the person's zone
// ============================================================================
//
// The model reads the phrase against the given now and zone and supplies a wall-clock `normalised` value; this code
// checks that value against what the phrase plainly says (its numbers, its day words) and converts it in the zone.
// It answers candidates whenever the phrase is genuinely open (no hour, "next Friday", "end of day", near midnight,
// a clock change) and whenever the model's reading disagrees with the words. Exact-format input ("now", an ISO
// instant with an offset, `2026-11-30 14:00`, "in 2 hours") needs no model. The words are read in English; labels
// for the person are formatted with Intl in the locale given.

import { resolveOptions, type Resolution, type ResolveOptions } from './types.js';
import { instantToWallClock, isTimeZone, readWallClock, zoneOffsetText } from './zone.js';

/** How labels are written for the person. Defaults: `en-GB`, 12-hour ("Sun 29 Nov, 10:00 am"). @public */
export interface ResolveLabelOptions {
  /** A BCP 47 locale. */
  readonly locale?: string | undefined;
  /** 12-hour clock. When a locale is given without this, the locale's own clock is used. */
  readonly hour12?: boolean | undefined;
}

/** What `resolveDateTime` is given. @public */
export interface DateTimeInput {
  /** The person's own words ("today morning at 10"). */
  readonly phrase: string;
  /** The model's reading of the phrase as a wall clock in `zone`: `YYYY-MM-DDTHH:MM`, or `YYYY-MM-DD` for a date. */
  readonly normalised?: string | undefined;
  /** The server's now (ms or a Date); never the model's. */
  readonly now: number | Date;
  /** The person's IANA zone. */
  readonly zone: string;
  readonly kind: 'date_time' | 'date';
  readonly labels?: ResolveLabelOptions | undefined;
}

const MIN = 60_000;
const DAY_MS = 86_400_000;
const LOCAL_EXACT = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/;
const ABSOLUTE_EXACT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})$/;
const NORMALISED = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2})?)?$/;

const two = (n: number): string => String(n).padStart(2, '0');

function realDate(ymd: string): boolean {
  const m = DATE_ONLY.exec(ymd);
  if (m === null) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

const addDays = (ymd: string, n: number): string =>
  new Date(Date.parse(`${ymd}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
const weekdayOf = (ymd: string): number => new Date(`${ymd}T00:00:00Z`).getUTCDay();
const daysBetween = (a: string, b: string): number =>
  Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);

// ---------------------------------------------------------------------------------------------------------------
// Labels (Intl)
// ---------------------------------------------------------------------------------------------------------------

interface Labeller {
  readonly instant: (t: number) => string;
  readonly day: (ymd: string) => string;
  readonly time: (hhmm: string) => string;
}

function labeller(zone: string, nowMs: number, opts: ResolveLabelOptions | undefined): Labeller {
  const locale = opts?.locale ?? 'en-GB';
  const hour12 = opts?.hour12 ?? (opts?.locale === undefined ? true : undefined);
  const clock: Intl.DateTimeFormatOptions = {
    hour: 'numeric',
    minute: '2-digit',
    ...(hour12 === undefined ? {} : { hour12 }),
  };
  const thisYear = instantToWallClock(nowMs, zone).slice(0, 4);
  const dayOpts = (year: boolean): Intl.DateTimeFormatOptions => ({
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    ...(year ? { year: 'numeric' } : {}),
  });
  return {
    instant: (t) => {
      const year = instantToWallClock(t, zone).slice(0, 4) !== thisYear;
      return new Intl.DateTimeFormat(locale, { ...dayOpts(year), ...clock, timeZone: zone }).format(
        new Date(t),
      );
    },
    day: (ymd) =>
      new Intl.DateTimeFormat(locale, {
        ...dayOpts(ymd.slice(0, 4) !== thisYear),
        timeZone: 'UTC',
      }).format(new Date(`${ymd}T12:00:00Z`)),
    time: (hhmm) =>
      new Intl.DateTimeFormat(locale, { ...clock, timeZone: 'UTC' }).format(
        new Date(`2000-01-01T${hhmm}:00Z`),
      ),
  };
}

/**
 * "Sun 29 Nov, 10:00 am" for an instant in the person's zone (with the year when it is not this year), in the
 * locale given.
 * @public
 */
export function localLabel(
  instant: number,
  zone: string,
  now: number | Date,
  labels?: ResolveLabelOptions,
): string {
  return labeller(zone, now instanceof Date ? now.getTime() : now, labels).instant(instant);
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the words (no model)
// ---------------------------------------------------------------------------------------------------------------

const NUMBER_WORDS: Readonly<Record<string, string>> = {
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
  eleven: '11',
  twelve: '12',
};
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const WEEKDAY = '(sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)(?:day|nesday|sday|urday|rsday)?';
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = '(jan|feb|mar|apr|may|jun|jul|aug|sept|sep|oct|nov|dec)[a-z]*\\.?';
const MERIDIEM = '(am|pm|a\\.m\\.?|p\\.m\\.?)';
const UNIT_AFTER = `(?!\\s*(?::|\\d|minutes?\\b|mins?\\b|hours?\\b|hrs?\\b|days?\\b|weeks?\\b|months?\\b|st\\b|nd\\b|rd\\b|th\\b|${MONTH}))`;

/** The phrase in a form the cues read: lower case, number words as digits, "half past 10" as 10:30. */
function plainPhrase(phrase: string): string {
  let p = ` ${phrase
    .toLowerCase()
    .replace(/[,;!?]/g, ' ')
    .replace(/\s+/g, ' ')} `;
  p = p.replace(
    /\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)\b/g,
    (w) => NUMBER_WORDS[w] ?? w,
  );
  p = p
    .replace(/\bhalf past (\d{1,2})\b/g, '$1:30')
    .replace(/\bquarter past (\d{1,2})\b/g, '$1:15');
  p = p.replace(
    /\bquarter to (\d{1,2})\b/g,
    (_m, h: string) => `${(Number(h) + 11) % 12 || 12}:45`,
  );
  return p;
}

type Part = 'morning' | 'afternoon' | 'evening' | 'night';

interface TimeCue {
  /** The readings the words allow, `HH:MM`. Empty when the words give no time. */
  readonly allowed: readonly string[];
  /** The other reading of a bare hour (10 -> 22:00): the model choosing it is a disagreement, never silent. */
  readonly alternates: readonly string[];
  /** The words leave the time open (a part of the day with no hour, "end of day"): always candidates. */
  readonly open: boolean;
  /** A time was stated at all. */
  readonly stated: boolean;
  readonly why: string;
}

function partOf(p: string): Part | undefined {
  if (/\b(this morning|morning|before noon)\b/.test(p)) return 'morning';
  if (/\bafternoon\b/.test(p)) return 'afternoon';
  if (/\b(evening|tonight)\b/.test(p)) return 'evening';
  if (/\bnight\b/.test(p)) return 'night';
  return undefined;
}

function timeCue(p: string): TimeCue {
  const part = partOf(p);
  const allowed = new Set<string>();
  const alternates = new Set<string>();
  let rest = p;
  const take = (re: RegExp, f: (m: RegExpExecArray) => void): void => {
    for (let m = re.exec(rest); m !== null; m = re.exec(rest)) {
      f(m);
      rest = rest.slice(0, m.index) + ' '.repeat(m[0].length) + rest.slice(m.index + m[0].length);
      re.lastIndex = 0;
    }
  };
  const add = (h: number, mi: number, meridiem: string | undefined): void => {
    if (h > 23 || mi > 59) return;
    const hhmm = (x: number): string => `${two(x)}:${two(mi)}`;
    if (meridiem !== undefined) {
      if (h < 1 || h > 12) return;
      allowed.add(hhmm((h % 12) + (meridiem.startsWith('p') ? 12 : 0)));
      return;
    }
    if (h === 0 || h > 12) {
      allowed.add(hhmm(h));
      return;
    }
    if (part === 'morning') {
      allowed.add(hhmm(h % 12));
      return;
    }
    if (part === 'afternoon' || part === 'evening') {
      allowed.add(hhmm(h === 12 ? 12 : h + 12));
      return;
    }
    if (part === 'night') {
      allowed.add(hhmm(h >= 6 && h < 12 ? h + 12 : h % 12));
      return;
    }
    // A bare hour reads as the number said; the other half of the day is the alternate.
    allowed.add(hhmm(h));
    alternates.add(hhmm(h === 12 ? 0 : h + 12));
  };
  take(new RegExp(`\\b(\\d{1,2}):(\\d{2})\\s*${MERIDIEM}?(?![a-z])`, 'g'), (m) =>
    add(Number(m[1]), Number(m[2]), m[3]),
  );
  take(new RegExp(`\\b(\\d{1,2})\\s*${MERIDIEM}(?![a-z])`, 'g'), (m) => add(Number(m[1]), 0, m[2]));
  take(/\b(\d{1,2})\s*o'?\s?clock\b/g, (m) => add(Number(m[1]), 0, undefined));
  take(
    new RegExp(
      `\\b(?:at|by|around|about|before|after|until|till|from)\\s+(\\d{1,2})\\b${UNIT_AFTER}`,
      'g',
    ),
    (m) => add(Number(m[1]), 0, undefined),
  );
  if (/\b(noon|midday)\b/.test(rest)) allowed.add('12:00');
  if (/\bmidnight\b/.test(rest)) allowed.add('00:00');
  if (allowed.size > 0)
    return {
      allowed: [...allowed],
      alternates: [...alternates].filter((a) => !allowed.has(a)),
      open: false,
      stated: true,
      why: 'the time you said',
    };
  if (/\b(end of (the )?day|eod|close of business|cob|end of business)\b/.test(rest))
    return {
      allowed: ['17:00', '23:59'],
      alternates: [],
      open: true,
      stated: true,
      why: '"end of day" can mean close of business or the very end of the day',
    };
  if (/\bfirst thing\b/.test(rest))
    return {
      allowed: ['08:00', '09:00'],
      alternates: [],
      open: true,
      stated: true,
      why: '"first thing" names no hour',
    };
  if (/\blunch(time)?\b/.test(rest))
    return {
      allowed: ['12:00', '13:00'],
      alternates: [],
      open: true,
      stated: true,
      why: '"lunchtime" names no hour',
    };
  const suggest: Record<Part, readonly string[]> = {
    morning: ['09:00', '10:00'],
    afternoon: ['14:00', '15:00'],
    evening: ['18:00', '19:00'],
    night: ['20:00', '22:00'],
  };
  if (part !== undefined)
    return {
      allowed: suggest[part],
      alternates: [],
      open: true,
      stated: true,
      why: `"${part}" names no hour`,
    };
  return { allowed: [], alternates: [], open: false, stated: false, why: '' };
}

interface DateCue {
  /** The days the words allow; undefined when the words name no day. */
  readonly allowed: readonly string[] | undefined;
  readonly why: Readonly<Record<string, string>>;
}

/** The day the words name, relative to today in the person's zone. */
function dateCue(p: string, today: string): DateCue {
  const sets: string[][] = [];
  const why: Record<string, string> = {};
  const put = (days: readonly string[], reason: (d: string) => string): void => {
    const real = days.filter(realDate);
    if (real.length === 0) return;
    sets.push(real);
    for (const d of real) why[d] ??= reason(d);
  };
  if (/\bday after tomorrow\b/.test(p)) put([addDays(today, 2)], () => 'the day after tomorrow');
  else if (/\b(tomorrow|tmrw|tmr)\b/.test(p)) put([addDays(today, 1)], () => 'tomorrow');
  if (/\b(yesterday|last night)\b/.test(p)) put([addDays(today, -1)], () => 'yesterday');
  if (/\b(today|tonight|this morning|this afternoon|this evening)\b/.test(p))
    put([today], () => 'today');
  for (const m of p.matchAll(/\bin (\d{1,3}) days?\b/g))
    put([addDays(today, Number(m[1]))], () => `in ${m[1]} days`);
  for (const m of p.matchAll(/\b(\d{1,3}) days? ago\b/g))
    put([addDays(today, -Number(m[1]))], () => `${m[1]} days ago`);
  const wd = new RegExp(`\\b(next|this|last|on|coming)?\\s*${WEEKDAY}\\b`, 'g');
  for (const m of p.matchAll(wd)) {
    const target = WEEKDAYS.findIndex((w) => w.startsWith(m[2] ?? '~'));
    if (target < 0) continue;
    const name = WEEKDAYS[target] ?? '';
    const ahead = (target - weekdayOf(today) + 7) % 7;
    const coming = addDays(today, ahead === 0 ? 7 : ahead);
    if (m[1] === 'next')
      put([coming, addDays(coming, 7)], (d) =>
        d === coming ? `the coming ${name}` : `${name} of the week after`,
      );
    else if (m[1] === 'last')
      put([addDays(today, -((weekdayOf(today) - target + 7) % 7 || 7))], () => `last ${name}`);
    else if (ahead === 0)
      put([today, coming], (d) => (d === today ? `today, a ${name}` : `${name} next week`));
    else put([coming], () => `the coming ${name}`);
  }
  const yearM = /\b(20\d{2})\b/.exec(p);
  const nearestYear = (mo: number, d: number): string => {
    if (yearM !== null) return `${yearM[1]}-${two(mo)}-${two(d)}`;
    const y = Number(today.slice(0, 4));
    const options = [y - 1, y, y + 1].map((yy) => `${yy}-${two(mo)}-${two(d)}`).filter(realDate);
    return (
      options.sort(
        (a, b) => Math.abs(daysBetween(today, a)) - Math.abs(daysBetween(today, b)),
      )[0] ?? `${y}-${two(mo)}-${two(d)}`
    );
  };
  const monthIndex = (s: string): number => MONTHS.indexOf(s.slice(0, 3)) + 1;
  for (const m of p.matchAll(
    new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH}`, 'g'),
  ))
    put([nearestYear(monthIndex(m[2] ?? ''), Number(m[1]))], () => 'the date you said');
  for (const m of p.matchAll(new RegExp(`\\b${MONTH}\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?!:)`, 'g')))
    put([nearestYear(monthIndex(m[1] ?? ''), Number(m[2]))], () => 'the date you said');
  for (const m of p.matchAll(/\b(\d{4}-\d{2}-\d{2})\b/g))
    put([m[1] ?? ''], () => 'the date you said');
  for (const m of p.matchAll(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/g)) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    const year = m[3] === undefined ? undefined : m[3].length === 2 ? `20${m[3]}` : m[3];
    const at = (mo: number, d: number): string =>
      year === undefined ? nearestYear(mo, d) : `${year}-${two(mo)}-${two(d)}`;
    const dm = at(b, a);
    const md = at(a, b);
    put(dm === md ? [dm] : [dm, md], (d) => (d === dm ? 'read day first' : 'read month first'));
  }
  if (sets.length === 0) return { allowed: undefined, why };
  let both = sets[0] ?? [];
  for (const s of sets.slice(1)) both = both.filter((d) => s.includes(d));
  // Words that contradict each other ("Friday 5 Dec" when that is a Saturday) are offered, not settled.
  const allowed = both.length > 0 ? both : [...new Set(sets.flat())];
  return { allowed, why };
}

/** "in 2 hours", "30 minutes ago": computed from now, no model needed. */
function relativeOffset(p: string): { readonly ms: number; readonly words: string } | undefined {
  const amount = (s: string): number =>
    s === 'a' || s === 'an' ? 1 : s === 'half an' ? 0.5 : Number(s);
  const unit = (s: string): number => (s.startsWith('h') ? 60 * MIN : MIN);
  const ahead = /\bin (\d{1,4}|an?|half an) (minutes?|mins?|hours?|hrs?)\b/.exec(p);
  if (ahead !== null)
    return {
      ms: amount(ahead[1] ?? '') * unit(ahead[2] ?? ''),
      words: `${ahead[1]} ${ahead[2]} from now`,
    };
  const ago = /\b(\d{1,4}|an?|half an) (minutes?|mins?|hours?|hrs?) ago\b/.exec(p);
  if (ago !== null)
    return { ms: -amount(ago[1] ?? '') * unit(ago[2] ?? ''), words: `${ago[1]} ${ago[2]} ago` };
  return undefined;
}

// ---------------------------------------------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------------------------------------------

/**
 * Turn a date or time phrase into an exact moment (or day), as the person would say it.
 *
 * @param input the phrase, the model's wall-clock reading of it, the server's now and the person's zone.
 * @param options thresholds (the window, the most candidates).
 * @returns `exact` (value: an ISO instant in UTC, or `YYYY-MM-DD` for a date), `candidates` when the words are open
 * or the model's reading disagrees with them, or `none` (unknown zone, no reading, outside the window).
 * @public
 */
export function resolveDateTime(
  input: DateTimeInput,
  options?: Partial<ResolveOptions>,
): Resolution {
  const o = resolveOptions(options);
  const nowMs = input.now instanceof Date ? input.now.getTime() : input.now;
  const zone = input.zone;
  if (!isTimeZone(zone))
    return {
      kind: 'none',
      reason: `the time zone "${String(zone).slice(0, 64)}" is not known, so no time can be read`,
    };
  const L = labeller(zone, nowMs, input.labels);
  const phrase = input.phrase.trim();
  const wallNow = instantToWallClock(nowMs, zone);
  const today = wallNow.slice(0, 10);
  const inWindow = (t: number): boolean => Math.abs(t - nowMs) <= o.windowDays * DAY_MS;
  const tooFar = `more than ${o.windowDays} days from now — check the year and ask the person`;
  const exactAt = (t: number, how: string): Resolution => {
    if (!inWindow(t)) return { kind: 'none', reason: `${L.instant(t)} is ${tooFar}` };
    if (input.kind === 'date') {
      const d = instantToWallClock(t, zone).slice(0, 10);
      return { kind: 'exact', value: d, label: L.day(d), how };
    }
    return {
      kind: 'exact',
      value: new Date(t).toISOString(),
      label: L.instant(t),
      how: `${how} (${zone}, ${zoneOffsetText(t, zone)})`,
    };
  };

  // 1. Exact formats need no model.
  if (/^(right |just )?now$/i.test(phrase)) return exactAt(Math.floor(nowMs / MIN) * MIN, 'now');
  if (ABSOLUTE_EXACT.test(phrase)) {
    const t = Date.parse(phrase);
    if (!Number.isNaN(t)) return exactAt(t, 'an exact moment as typed');
  }
  if (input.kind === 'date' && DATE_ONLY.test(phrase)) {
    if (!realDate(phrase)) return { kind: 'none', reason: `${phrase} is not a real date` };
    if (Math.abs(daysBetween(today, phrase)) > o.windowDays)
      return { kind: 'none', reason: `${phrase} is ${tooFar}` };
    return { kind: 'exact', value: phrase, label: L.day(phrase), how: 'a date as typed' };
  }
  const p = plainPhrase(phrase);
  const rel = relativeOffset(p);
  if (rel !== undefined && input.kind === 'date_time')
    return exactAt(Math.floor((nowMs + rel.ms) / MIN) * MIN, rel.words);

  const typedLocal = LOCAL_EXACT.exec(phrase);
  const norm =
    typedLocal !== null
      ? `${phrase.slice(0, 10)}T${phrase.slice(11, 16)}`
      : input.normalised?.trim();
  if (norm === undefined || norm === '') {
    return {
      kind: 'none',
      reason: `"${phrase}" needs reading first: call again with normalised as ${input.kind === 'date' ? 'YYYY-MM-DD' : 'YYYY-MM-DDTHH:MM'} in the person's time (now is ${wallNow} in ${zone})`,
    };
  }
  const nm = NORMALISED.exec(norm);
  if (nm === null || !realDate(nm[1] ?? ''))
    return {
      kind: 'none',
      reason: `the reading "${norm.slice(0, 40)}" is not a ${input.kind === 'date' ? 'YYYY-MM-DD date' : 'YYYY-MM-DDTHH:MM wall-clock time'}`,
    };
  const nDate = nm[1] ?? '';
  const nTime = nm[2] === undefined ? undefined : `${nm[2]}:${nm[3]}`;
  if (nTime !== undefined && (Number(nm[2]) > 23 || Number(nm[3]) > 59))
    return { kind: 'none', reason: `the reading "${norm}" is not a real time` };

  // 2. The day: what the words say, checked against the model's reading.
  const dc: DateCue =
    typedLocal !== null ? { allowed: [nDate], why: { [nDate]: 'as typed' } } : dateCue(p, today);
  const reasons: string[] = [];
  let dates: string[];
  const dateWhy: Record<string, string> = { ...dc.why };
  if (dc.allowed === undefined) dates = [nDate];
  else if (!dc.allowed.includes(nDate)) {
    dates = [...dc.allowed];
    reasons.push(`the reading (${L.day(nDate)}) does not match the day the words name`);
  } else {
    dates = dc.allowed.length > 1 ? [...dc.allowed] : [nDate];
    if (dates.length > 1) reasons.push('the words can name more than one day');
  }

  if (input.kind === 'date') {
    const ok = dates.filter((d) => Math.abs(daysBetween(today, d)) <= o.windowDays);
    if (ok.length === 0)
      return { kind: 'none', reason: `${L.day(dates[0] ?? nDate)} is ${tooFar}` };
    if (ok.length === 1 && reasons.length === 0) {
      const d = ok[0] ?? nDate;
      return { kind: 'exact', value: d, label: L.day(d), how: `read "${phrase}" as ${L.day(d)}` };
    }
    return {
      kind: 'candidates',
      reason: reasons.join('; ') || 'the words can name more than one day',
      candidates: ok
        .slice(0, o.maxCandidates)
        .map((d) => ({ value: d, label: L.day(d), why: dateWhy[d] ?? 'the reading given' })),
    };
  }

  // 3. The time: what the words say, checked against the model's reading.
  const tc: TimeCue =
    typedLocal !== null
      ? { allowed: [nTime ?? ''], alternates: [], open: false, stated: true, why: 'as typed' }
      : timeCue(p);
  let times: string[];
  if (!tc.stated) {
    if (nTime === undefined)
      return {
        kind: 'none',
        reason: `"${phrase}" gives no time of day: ask the person what time on ${L.day(dates[0] ?? nDate)}`,
      };
    // No time words at all, yet the model has an hour: it was not said, so it is not taken.
    return {
      kind: 'none',
      reason: `"${phrase}" gives no time of day (the reading ${L.time(nTime)} was not in the words): ask the person what time`,
    };
  }
  if (tc.open) {
    times = [...tc.allowed];
    reasons.push(tc.why);
  } else if (nTime === undefined || !tc.allowed.includes(nTime)) {
    times = [...tc.allowed, ...tc.alternates];
    reasons.push(
      nTime === undefined
        ? 'the reading has no time'
        : `the reading (${L.time(nTime)}) does not match the time in the words`,
    );
  } else {
    times = [nTime];
  }

  // Near midnight with no day named, "today" and "tomorrow" are both fair readings.
  if (
    dc.allowed === undefined &&
    times.length === 1 &&
    /^(23|00):/.test(times[0] ?? '') &&
    (nDate === today || nDate === addDays(today, 1))
  ) {
    dates = [today, addDays(today, 1)];
    dateWhy[today] = 'today';
    dateWhy[addDays(today, 1)] = 'tomorrow';
    reasons.push('a time this close to midnight could be today or tomorrow');
  }

  // 4. Every reading as real instants (a clock change can make one wall clock two moments, or none).
  type Option = { readonly t: number; readonly why: string; readonly mark?: string };
  const all: Option[] = [];
  for (const d of dates) {
    for (const hhmm of times) {
      const reading = readWallClock(`${d}T${hhmm}`, zone);
      if (reading === undefined) continue;
      const whyBase =
        [
          dates.length > 1 ? dateWhy[d] : undefined,
          times.length > 1
            ? tc.alternates.includes(hhmm)
              ? `${L.time(hhmm)}, the other half of the day`
              : L.time(hhmm)
            : undefined,
        ]
          .filter((x) => x !== undefined)
          .join(', ') || 'as read';
      if (reading.kind === 'ok') all.push({ t: reading.instant, why: whyBase });
      else if (reading.kind === 'repeated') {
        reasons.push(`the clocks go back then, so ${L.time(hhmm)} happens twice`);
        reading.instants.forEach((t, i) =>
          all.push({
            t,
            why: `${whyBase}; the ${i === 0 ? 'first' : 'second'} ${L.time(hhmm)} (${zoneOffsetText(t, zone)})`,
            mark: zoneOffsetText(t, zone),
          }),
        );
      } else {
        reasons.push(`the clocks go forward then, so ${L.time(hhmm)} does not exist`);
        for (const t of [reading.earlier, reading.later])
          all.push({
            t,
            why: `${whyBase}; ${L.time(hhmm)} is skipped, this is ${L.instant(t)}`,
            mark: zoneOffsetText(t, zone),
          });
      }
    }
  }
  const seen = new Set<number>();
  const unique = all.filter((x) => (seen.has(x.t) ? false : (seen.add(x.t), true)));
  const ok = unique.filter((x) => inWindow(x.t));
  if (ok.length === 0)
    return { kind: 'none', reason: `${L.instant(unique[0]?.t ?? nowMs)} is ${tooFar}` };
  if (ok.length === 1 && reasons.length === 0) {
    const only = ok[0] as Option;
    return exactAt(only.t, `read "${phrase}" as ${L.instant(only.t)}`);
  }
  return {
    kind: 'candidates',
    reason: [...new Set(reasons)].join('; ') || 'the words fit more than one moment',
    candidates: ok
      .slice(0, o.maxCandidates)
      .map((x) => ({
        value: new Date(x.t).toISOString(),
        label: `${L.instant(x.t)}${x.mark === undefined ? '' : ` (${x.mark})`}`,
        why: x.why,
      })),
  };
}
