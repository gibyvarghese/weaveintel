// SPDX-License-Identifier: MIT
// Resolving values. Pure: a fixed now, fake ports, no network.
//
// WHAT THESE PROVE
//   1. A date phrase becomes the exact UTC instant in the person's zone, and is echoed in their local words.
//   2. Open words ("this morning", "next Friday", near midnight, a clock change) and a model reading that disagrees
//      with the words come back as candidates, never silently settled. A reading too far from now is refused.
//   3. A record comes only from what a port returned: an id short-circuits, the fused searches pick a clear winner,
//      a near-tie and two of the person's own rows are offered, nothing is none.
//   4. A choice matches exactly, fuzzily when only one is close, and offers several when several are.
//   5. The tool reports only exact values as seen, and tells the model what to do next.
// Each positive case sits beside a negative that would fail if the rule were not there.
import { describe, expect, it } from 'vitest';
import { weaveContext as createExecutionContext } from '@weaveintel/core';
import {
  resolveChoice,
  resolveDateTime,
  resolveRecord,
  resolveValueTool,
  readResolveArgs,
  looseArgumentsFrom,
  type RecordHit,
  type RecordPorts,
  type ResolvedValue,
} from './index.js';
/** Sun 29 Nov 2026, 08:00 in Auckland (UTC+13) and 00:30 in Kolkata (UTC+5:30). */
const NOW = Date.parse('2026-11-28T19:00:00Z');
const AKL = 'Pacific/Auckland';
const KOL = 'Asia/Kolkata';

const dt = (
  phrase: string,
  normalised: string | undefined,
  zone = AKL,
  extra: { windowDays?: number } = {},
) => resolveDateTime({ phrase, normalised, now: NOW, zone, kind: 'date_time' }, extra);

describe('resolveDateTime', () => {
  it('reads "today morning at 10" as the exact instant in Auckland and in Kolkata', () => {
    const akl = dt('today morning at 10', '2026-11-29T10:00');
    expect(akl).toMatchObject({
      kind: 'exact',
      value: '2026-11-28T21:00:00.000Z',
      label: 'Sun 29 Nov, 10:00 am',
    });
    const kol = dt('today morning at 10', '2026-11-29T10:00', KOL);
    expect(kol).toMatchObject({
      kind: 'exact',
      value: '2026-11-29T04:30:00.000Z',
      label: 'Sun 29 Nov, 10:00 am',
    });
    if (kol.kind === 'exact') expect(kol.how).toContain('UTC+5:30');
  });

  it('refuses a reading of "today" that names another day', () => {
    const r = dt('today morning at 10', '2026-11-30T10:00');
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.value)).toEqual(['2026-11-28T21:00:00.000Z']);
  });

  it('offers hours for "this morning" with no hour, and takes no invented hour', () => {
    const r = dt('this morning', '2026-11-29T09:00');
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.label)).toEqual([
        'Sun 29 Nov, 9:00 am',
        'Sun 29 Nov, 10:00 am',
      ]);
    // Negative: with the hour said, it is exact.
    expect(dt('this morning at 9', '2026-11-29T09:00').kind).toBe('exact');
    // No time words at all: the model's hour is not taken.
    expect(dt('tomorrow', '2026-11-30T09:00').kind).toBe('none');
  });

  it('a reading that disagrees with the number said is offered, never silent', () => {
    const r = dt('tomorrow at 10', '2026-11-30T22:00');
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.label)).toEqual([
        'Mon 30 Nov, 10:00 am',
        'Mon 30 Nov, 10:00 pm',
      ]);
    expect(dt('tomorrow at 10', '2026-11-30T10:00')).toMatchObject({
      kind: 'exact',
      value: '2026-11-29T21:00:00.000Z',
    });
    expect(dt('tomorrow at 10pm', '2026-11-30T22:00')).toMatchObject({
      kind: 'exact',
      value: '2026-11-30T09:00:00.000Z',
    });
  });

  it('"next Friday" is two dates; "this Friday" is one', () => {
    const r = dt('next Friday at 10am', '2026-12-04T10:00');
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.label)).toEqual([
        'Fri 4 Dec, 10:00 am',
        'Fri 11 Dec, 10:00 am',
      ]);
    expect(dt('this Friday at 10am', '2026-12-04T10:00')).toMatchObject({
      kind: 'exact',
      label: 'Fri 4 Dec, 10:00 am',
    });
    expect(dt('this Friday at 10am', '2026-12-11T10:00').kind).toBe('candidates');
  });

  it('"end of day" is offered as two times', () => {
    const r = dt('today end of day', '2026-11-29T17:00');
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.label)).toEqual([
        'Sun 29 Nov, 5:00 pm',
        'Sun 29 Nov, 11:59 pm',
      ]);
  });

  it('near midnight with no day named could be today or tomorrow', () => {
    const r = dt('at 11:30 pm', '2026-11-29T23:30');
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.label)).toEqual([
        'Sun 29 Nov, 11:30 pm',
        'Mon 30 Nov, 11:30 pm',
      ]);
    expect(dt('tonight at 11:30 pm', '2026-11-29T23:30')).toMatchObject({
      kind: 'exact',
      value: '2026-11-29T10:30:00.000Z',
    });
    // Negative: an ordinary evening hour is not near midnight.
    expect(dt('at 9:30 pm', '2026-11-29T21:30').kind).toBe('exact');
  });

  it('a wall clock in the hour the clocks skip, or repeat, is offered as the real moments', () => {
    const gap = dt('27 Sep at 2:30 am', '2026-09-27T02:30');
    expect(gap.kind).toBe('candidates');
    if (gap.kind === 'candidates') {
      expect(gap.reason).toContain('does not exist');
      expect(gap.candidates.map((c) => c.value)).toEqual([
        '2026-09-26T13:30:00.000Z',
        '2026-09-26T14:30:00.000Z',
      ]);
    }
    const overlap = dt('4 April 2027 at 2:30 am', '2027-04-04T02:30');
    expect(overlap.kind).toBe('candidates');
    if (overlap.kind === 'candidates')
      expect(overlap.candidates.map((c) => c.value)).toEqual([
        '2027-04-03T13:30:00.000Z',
        '2027-04-03T14:30:00.000Z',
      ]);
    // Negative: the same day an hour later is ordinary.
    expect(dt('27 Sep at 4:30 am', '2026-09-27T04:30')).toMatchObject({
      kind: 'exact',
      value: '2026-09-26T15:30:00.000Z',
    });
  });

  it('refuses a reading further from now than the window, unless the window allows it', () => {
    expect(dt('1 Jan 2029 at 10am', '2029-01-01T10:00').kind).toBe('none');
    expect(dt('1 Jan 2029 at 10am', '2029-01-01T10:00', AKL, { windowDays: 1000 }).kind).toBe(
      'exact',
    );
  });

  it('exact formats need no model; other words do', () => {
    expect(dt('now', undefined)).toMatchObject({
      kind: 'exact',
      value: '2026-11-28T19:00:00.000Z',
    });
    expect(dt('2026-11-30T14:00:00+13:00', undefined)).toMatchObject({
      kind: 'exact',
      value: '2026-11-30T01:00:00.000Z',
    });
    expect(dt('2026-11-30 14:00', undefined)).toMatchObject({
      kind: 'exact',
      value: '2026-11-30T01:00:00.000Z',
      label: 'Mon 30 Nov, 2:00 pm',
    });
    expect(dt('in 2 hours', undefined)).toMatchObject({
      kind: 'exact',
      value: '2026-11-28T21:00:00.000Z',
    });
    expect(dt('tomorrow at 10', undefined).kind).toBe('none');
    expect(dt('tomorrow at 10', 'soon').kind).toBe('none');
  });

  it('a date is a calendar day, checked against the words', () => {
    expect(
      resolveDateTime({
        phrase: 'tomorrow',
        normalised: '2026-11-30',
        now: NOW,
        zone: AKL,
        kind: 'date',
      }),
    ).toMatchObject({ kind: 'exact', value: '2026-11-30', label: 'Mon 30 Nov' });
    expect(
      resolveDateTime({
        phrase: 'tomorrow',
        normalised: '2026-12-01',
        now: NOW,
        zone: AKL,
        kind: 'date',
      }).kind,
    ).toBe('candidates');
  });
});

// ----------------------------------------------------------------------------------------------------------------

const row = (id: string, label: string, score?: number): RecordHit => ({
  id,
  label,
  ...(score === undefined ? {} : { score }),
});

function ports(opts: {
  exact?: readonly RecordHit[];
  meaning?: readonly RecordHit[] | 'down';
  words?: readonly RecordHit[];
  own?: readonly string[];
}): RecordPorts & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    exactLookup: async (_t, w) => {
      calls.push(`exact:${w}`);
      return opts.exact ?? [];
    },
    meaningSearch: async (_t, w) => {
      calls.push(`meaning:${w}`);
      if (opts.meaning === 'down') throw new Error('index unavailable');
      return opts.meaning ?? [];
    },
    lexicalSearch: async (_t, w) => {
      calls.push(`words:${w}`);
      return opts.words ?? [];
    },
    belongsTo: (r) => (opts.own ?? []).includes(r.id),
  };
}

const DELL = row('a1', 'Dell Latitude laptop', 0.9);
const HP = row('a2', 'HP EliteBook laptop', 0.9);
const PRINTER = row('a3', 'Floor 2 printer', 0.4);

describe('resolveRecord', () => {
  it('an exact number short-circuits the searches', async () => {
    const p = ports({
      exact: [row('inc-1', 'INC0012345 Email down')],
      words: [row('inc-2', 'Email slow')],
    });
    expect(
      await resolveRecord({ words: 'about INC0012345 please', table: 'incident', ports: p }),
    ).toMatchObject({ kind: 'exact', value: 'inc-1', table: 'incident' });
    expect(p.calls).toEqual(['exact:INC0012345']);
    // Negative: a number the person cannot see falls through to the search, and is never returned as typed.
    const q = ports({ exact: [], words: [] });
    expect(await resolveRecord({ words: 'INC0099999', table: 'incident', ports: q })).toMatchObject(
      { kind: 'none' },
    );
  });

  it('fusion picks the clear winner, and a near-tie is offered', async () => {
    const clear = ports({
      meaning: [row('a1', 'Dell Latitude laptop', 0.92), row('a3', 'Floor 2 printer', 0.4)],
      words: [row('a1', 'Dell Latitude laptop', 3), row('a2', 'HP EliteBook laptop', 1)],
    });
    expect(
      await resolveRecord({ words: 'dell laptop', table: 'asset', ports: clear }),
    ).toMatchObject({ kind: 'exact', value: 'a1' });
    const tie = ports({
      meaning: [DELL, HP, PRINTER],
      words: [row('a1', 'Dell Latitude laptop', 1), row('a2', 'HP EliteBook laptop', 1)],
    });
    const r = await resolveRecord({ words: 'laptop', table: 'asset', ports: tie });
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.value).sort()).toEqual(['a1', 'a2']);
  });

  it('works on words alone when the meaning index is down, but a meaning-only top is not exact', async () => {
    const down = ports({
      meaning: 'down',
      words: [row('a1', 'Dell Latitude laptop', 3), row('a2', 'HP EliteBook laptop', 1)],
    });
    expect(await resolveRecord({ words: 'dell', table: 'asset', ports: down })).toMatchObject({
      kind: 'exact',
      value: 'a1',
    });
    const meaningOnly = ports({ meaning: [row('a9', 'Notebook computer', 0.8)], words: [] });
    expect(
      (await resolveRecord({ words: 'laptop', table: 'asset', ports: meaningOnly })).kind,
    ).toBe('candidates');
  });

  it('"my laptop": one of theirs is exact, two of theirs are offered, none of theirs is never exact', async () => {
    const hits = { meaning: [DELL, HP, PRINTER], words: [DELL, HP] };
    expect(
      await resolveRecord({
        words: 'my laptop',
        table: 'asset',
        ports: ports({ ...hits, own: ['a2'] }),
        context: { person: 'u1' },
      }),
    ).toMatchObject({ kind: 'exact', value: 'a2' });
    const two = await resolveRecord({
      words: 'my laptop',
      table: 'asset',
      ports: ports({ ...hits, own: ['a1', 'a2'] }),
      context: { person: 'u1' },
    });
    expect(two.kind).toBe('candidates');
    if (two.kind === 'candidates') expect(two.candidates.map((c) => c.value)).toEqual(['a1', 'a2']);
    expect(
      (
        await resolveRecord({
          words: 'my laptop',
          table: 'asset',
          ports: ports({ meaning: [DELL], words: [DELL], own: [] }),
          context: { person: 'u1' },
        })
      ).kind,
    ).toBe('candidates');
    // Negative: without "my", the single clear match is exact whoever holds it.
    expect(
      (
        await resolveRecord({
          words: 'dell laptop',
          table: 'asset',
          ports: ports({ meaning: [DELL], words: [DELL], own: [] }),
          context: { person: 'u1' },
        })
      ).kind,
    ).toBe('exact');
  });

  it('nothing is none', async () => {
    expect(
      await resolveRecord({ words: 'unicorn', table: 'asset', ports: ports({}) }),
    ).toMatchObject({ kind: 'none' });
  });

  it('a value no port returned can never come back', async () => {
    const offered = new Set(['a1', 'a2', 'a3', 'inc-1']);
    const cases: Array<[string, RecordPorts]> = [
      ['LAP-00999 laptop', ports({ meaning: [DELL], words: [] })],
      ['INC0012345', ports({ exact: [row('inc-1', 'INC0012345 Email down')] })],
      ['laptop a2', ports({ meaning: [DELL, HP], words: [HP, DELL] })],
      ['INC0012345', ports({ exact: [row('other', 'INC0099999 Not this one')], words: [] })],
    ];
    for (const [words, p] of cases) {
      const r = await resolveRecord({ words, table: 'asset', ports: p });
      const values =
        r.kind === 'exact'
          ? [r.value]
          : r.kind === 'candidates'
            ? r.candidates.map((c) => c.value)
            : [];
      for (const v of values) expect(offered.has(v)).toBe(true);
      expect(values).not.toContain(words);
    }
    // An exact lookup row that does not carry the number is not taken as the number.
    expect(
      (
        await resolveRecord({
          words: 'INC0012345',
          table: 'incident',
          ports: ports({ exact: [row('other', 'INC0099999 Not this one')] }),
        })
      ).kind,
    ).toBe('none');
  });
});

// ----------------------------------------------------------------------------------------------------------------

const PRIORITY = [
  { value: '1', label: 'Critical', synonyms: ['P1', 'sev 1'] },
  { value: '2', label: 'High' },
  { value: '3', label: 'Moderate' },
  { value: '4', label: 'Low' },
];
const CATEGORY = [
  { value: 'net_out', label: 'Network outage' },
  { value: 'net_slow', label: 'Network slow' },
  { value: 'hw', label: 'Hardware' },
];

describe('resolveChoice', () => {
  it('exact by label, value or another name', () => {
    expect(resolveChoice({ words: 'high', options: PRIORITY })).toMatchObject({
      kind: 'exact',
      value: '2',
      how: 'matched the label',
    });
    expect(resolveChoice({ words: 'P1', options: PRIORITY })).toMatchObject({
      kind: 'exact',
      value: '1',
    });
    expect(resolveChoice({ words: '4', options: PRIORITY })).toMatchObject({
      kind: 'exact',
      value: '4',
      how: 'matched the value',
    });
  });

  it('a single close spelling is the closest match; several are offered; none is none', () => {
    expect(resolveChoice({ words: 'hihg', options: PRIORITY })).toMatchObject({
      kind: 'exact',
      value: '2',
      how: 'closest match to "hihg"',
    });
    const r = resolveChoice({ words: 'network', options: CATEGORY });
    expect(r.kind).toBe('candidates');
    if (r.kind === 'candidates')
      expect(r.candidates.map((c) => c.value).sort()).toEqual(['net_out', 'net_slow']);
    expect(resolveChoice({ words: 'network outage', options: CATEGORY })).toMatchObject({
      kind: 'exact',
      value: 'net_out',
    });
    expect(resolveChoice({ words: 'banana', options: PRIORITY }).kind).toBe('none');
  });
});

// ----------------------------------------------------------------------------------------------------------------

describe('resolve_value tool', () => {
  const seen: ResolvedValue[] = [];
  const tool = resolveValueTool({
    now: () => NOW,
    zoneOf: () => AKL,
    recordPortsFor: (ctx) =>
      ctx.userId === undefined
        ? undefined
        : ports({ meaning: [DELL, HP], words: [DELL, HP], own: ['a1'] }),
    personOf: (ctx) => ctx.userId,
    choicesOf: async (_c, table, field) =>
      table === 'incident' && field === 'priority' ? PRIORITY : undefined,
    personTable: 'person',
    onSeen: (s) => {
      seen.push(s);
    },
  });
  const ctx = createExecutionContext({ userId: 'u1', tenantId: 't1' });
  const call = (args: Record<string, unknown>, c = ctx) =>
    tool.invoke(c, { name: 'resolve_value', arguments: args } as never);

  it('records exact values only, and tells the model what to do', async () => {
    seen.length = 0;
    const exact = await call({
      kind: 'date_time',
      words: 'today morning at 10',
      normalised: '2026-11-29T10:00',
    });
    expect(exact.content).toMatch(
      /^Use 2026-11-28T21:00:00.000Z \(Sun 29 Nov, 10:00 am\) — use exactly this value, and tell the person what you understood/,
    );
    const pick = await call({
      kind: 'date_time',
      words: 'this morning',
      normalised: '2026-11-29T09:00',
    });
    expect(pick.content).toContain('Ask the person to pick');
    expect(pick.content).not.toContain('ask_person');
    const mine = await call({ kind: 'record', table: 'asset', words: 'my laptop' });
    expect(mine.content).toContain('Use a1');
    const choice = await call({
      kind: 'choice',
      table: 'incident',
      field: 'priority',
      words: 'p1',
    });
    expect(choice.content).toContain('Use 1 (Critical)');
    const nothing = await call({
      kind: 'choice',
      table: 'incident',
      field: 'priority',
      words: 'banana',
    });
    expect(nothing.content).toContain('Nothing exact');
    expect(exact.metadata?.['resolution']).toMatchObject({
      kind: 'exact',
      value: '2026-11-28T21:00:00.000Z',
    });
    expect(seen.map((s) => [s.value, s.source, s.table])).toEqual([
      ['2026-11-28T21:00:00.000Z', 'resolved', undefined],
      ['a1', 'resolved', 'asset'],
      ['1', 'resolved', 'incident'],
    ]);
  });

  it('refuses a record lookup with nobody signed in, and a record kind with no table', async () => {
    expect(
      (await call({ kind: 'record', table: 'asset', words: 'laptop' }, createExecutionContext({})))
        .isError,
    ).toBe(true);
    expect((await call({ kind: 'group', words: 'network team' })).isError).toBe(true);
    expect((await call({ kind: 'bogus', words: 'x' })).isError).toBe(true);
  });

  it('reads the loose arguments a prompted-tools model sends, only when its profile says so', async () => {
    const weak = { agentic: { toolCalling: 'prompted' as const, structured: 'prompted' as const, reasoningControl: 'none' as const, reasoningReplay: 'none' as const } };
    const loose = resolveValueTool({
      now: () => NOW,
      zoneOf: () => AKL,
      recordPortsFor: () => undefined,
      choicesOf: async () => PRIORITY,
      profile: weak,
    });
    const run = (args: Record<string, unknown>, t = loose) => t.invoke(ctx, { name: 'resolve_value', arguments: args } as never);
    expect((await run({ kind: 'Choice', table: 'incident', field: 'priority', text: ' p1 ' })).content).toContain('Use 1 (Critical)');
    expect((await run({ arguments: JSON.stringify({ kind: 'datetime', words: 'today morning at 10', normalized: '2026-11-29T10:00' }) })).content).toMatch(/^Use 2026-11-28T21:00:00.000Z/);
    // An unreadable kind is never guessed; the model is told how to call again or to ask.
    const bad = await run({ kind: 'thing', words: 'x' });
    expect(bad.isError).toBe(true);
    expect(bad.content).toContain('ask the person');
    // The same loose call on a tool without a weak profile is read strictly.
    expect((await call({ kind: 'Choice', table: 'incident', field: 'priority', text: 'p1' })).isError).toBe(true);
    expect(looseArgumentsFrom(weak)).toBe(true);
    expect(looseArgumentsFrom({ agentic: { ...weak.agentic, toolCalling: 'native', structured: 'json_schema' } })).toBe(false);
    expect(readResolveArgs({ kind: 'date', words: 'x', normalized: 'n' }, false)).toEqual({ kind: 'date', words: 'x' });
  });
});
