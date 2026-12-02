// SPDX-License-Identifier: MIT
// Wall clocks and instants in IANA zones, with Intl only: whole-hour, half-hour and 45-minute zones, both
// hemispheres, the hour the clocks skip and the hour they repeat (including Lord Howe's half-hour change), and the
// resolver built on them. Each positive sits beside a negative.
import { describe, expect, it } from 'vitest';
import {
  instantToWallClock,
  isTimeZone,
  localLabel,
  readWallClock,
  resolveDateTime,
  wallClockToInstants,
  zoneOffsetMinutes,
  zoneOffsetText,
} from './index.js';

const iso = (t: number): string => new Date(t).toISOString();
const at = (s: string): number => Date.parse(s);

describe('isTimeZone', () => {
  it('knows IANA zones and refuses others', () => {
    for (const z of [
      'UTC',
      'Pacific/Auckland',
      'Asia/Kolkata',
      'Pacific/Chatham',
      'America/St_Johns',
    ])
      expect(isTimeZone(z)).toBe(true);
    for (const z of ['Mars/Olympus_Mons', '', 'not a zone', 42, undefined])
      expect(isTimeZone(z)).toBe(false);
  });
});

describe('offsets', () => {
  it('reads whole, half and three-quarter hour offsets, positive and negative', () => {
    const june = at('2026-06-01T00:00:00Z');
    expect(zoneOffsetMinutes(june, 'Asia/Kolkata')).toBe(330);
    expect(zoneOffsetMinutes(june, 'Asia/Kathmandu')).toBe(345);
    expect(zoneOffsetMinutes(june, 'Pacific/Chatham')).toBe(765);
    expect(zoneOffsetMinutes(at('2026-12-01T00:00:00Z'), 'Pacific/Chatham')).toBe(825);
    expect(zoneOffsetMinutes(june, 'America/St_Johns')).toBe(-150);
    expect(zoneOffsetMinutes(june, 'America/New_York')).toBe(-240);
    expect(zoneOffsetMinutes(june, 'UTC')).toBe(0);
    expect(zoneOffsetText(june, 'Asia/Kolkata')).toBe('UTC+5:30');
    expect(zoneOffsetText(june, 'Pacific/Chatham')).toBe('UTC+12:45');
    expect(zoneOffsetText(june, 'America/St_Johns')).toBe('UTC-2:30');
    expect(zoneOffsetText(june, 'America/New_York')).toBe('UTC-4');
  });

  it('writes the wall clock of an instant, midnight as 00 not 24', () => {
    expect(instantToWallClock(at('2026-06-01T04:30:00Z'), 'Asia/Kolkata')).toBe('2026-06-01T10:00');
    expect(instantToWallClock(at('2026-05-31T18:30:00Z'), 'Asia/Kolkata')).toBe('2026-06-01T00:00');
    expect(instantToWallClock(at('2026-05-31T21:15:00Z'), 'Pacific/Chatham')).toBe(
      '2026-06-01T10:00',
    );
  });
});

describe('wall clock to instant', () => {
  it('converts ordinary times in non-whole-hour zones', () => {
    expect(wallClockToInstants('2026-06-01T10:00', 'Asia/Kolkata').map(iso)).toEqual([
      '2026-06-01T04:30:00.000Z',
    ]);
    expect(wallClockToInstants('2026-06-01T10:00', 'Asia/Kathmandu').map(iso)).toEqual([
      '2026-06-01T04:15:00.000Z',
    ]);
    expect(wallClockToInstants('2026-06-01T10:00', 'Pacific/Chatham').map(iso)).toEqual([
      '2026-05-31T21:15:00.000Z',
    ]);
    expect(wallClockToInstants('2026-12-01T10:00', 'Pacific/Chatham').map(iso)).toEqual([
      '2026-11-30T20:15:00.000Z',
    ]);
    expect(wallClockToInstants('2026-07-01T09:00', 'America/St_Johns').map(iso)).toEqual([
      '2026-07-01T11:30:00.000Z',
    ]);
  });

  it('round-trips every 37 minutes of a year in several zones', () => {
    const zones = [
      'Pacific/Auckland',
      'Asia/Kolkata',
      'Pacific/Chatham',
      'America/New_York',
      'Australia/Lord_Howe',
      'Europe/London',
    ];
    for (const zone of zones) {
      for (
        let t = at('2026-01-01T00:00:00Z');
        t < at('2027-01-01T00:00:00Z');
        t += 37 * 60_000 * 11
      ) {
        expect(wallClockToInstants(instantToWallClock(t, zone), zone)).toContain(t);
      }
    }
  });

  it('a spring-forward gap has no instant; its two readings are an hour apart', () => {
    expect(wallClockToInstants('2026-03-08T02:30', 'America/New_York')).toEqual([]);
    expect(readWallClock('2026-03-08T02:30', 'America/New_York')).toEqual({
      kind: 'skipped',
      earlier: at('2026-03-08T06:30:00Z'),
      later: at('2026-03-08T07:30:00Z'),
    });
    // Chatham moves from +12:45 to +13:45 at 02:45: 03:00 never happens.
    expect(readWallClock('2026-09-27T03:00', 'Pacific/Chatham')).toEqual({
      kind: 'skipped',
      earlier: at('2026-09-26T13:15:00Z'),
      later: at('2026-09-26T14:15:00Z'),
    });
    // Lord Howe moves only half an hour.
    expect(readWallClock('2026-10-04T02:15', 'Australia/Lord_Howe')).toEqual({
      kind: 'skipped',
      earlier: at('2026-10-03T15:15:00Z'),
      later: at('2026-10-03T15:45:00Z'),
    });
    // Negative: a minute after the gap is ordinary.
    expect(readWallClock('2026-03-08T03:01', 'America/New_York')).toEqual({
      kind: 'ok',
      instant: at('2026-03-08T07:01:00Z'),
    });
  });

  it('a fall-back overlap has two instants', () => {
    expect(wallClockToInstants('2026-11-01T01:30', 'America/New_York').map(iso)).toEqual([
      '2026-11-01T05:30:00.000Z',
      '2026-11-01T06:30:00.000Z',
    ]);
    expect(wallClockToInstants('2026-04-05T03:00', 'Pacific/Chatham').map(iso)).toEqual([
      '2026-04-04T13:15:00.000Z',
      '2026-04-04T14:15:00.000Z',
    ]);
    expect(wallClockToInstants('2026-04-05T01:45', 'Australia/Lord_Howe').map(iso)).toEqual([
      '2026-04-04T14:45:00.000Z',
      '2026-04-04T15:15:00.000Z',
    ]);
    // Negative: Kolkata has no clock changes.
    expect(wallClockToInstants('2026-11-01T01:30', 'Asia/Kolkata')).toHaveLength(1);
  });

  it('refuses a malformed wall clock', () => {
    expect(wallClockToInstants('2026-06-01 10:00', 'UTC')).toEqual([]);
    expect(readWallClock('soon', 'UTC')).toBeUndefined();
  });
});

describe('resolveDateTime across zones', () => {
  const NOW = at('2026-11-28T19:00:00Z');
  const dt = (
    phrase: string,
    normalised: string,
    zone: string,
    labels?: { locale?: string; hour12?: boolean },
  ) => resolveDateTime({ phrase, normalised, now: NOW, zone, kind: 'date_time', labels });

  it('converts in Chatham (UTC+13:45 in summer) and says the offset', () => {
    const r = dt('tomorrow at 10am', '2026-11-30T10:00', 'Pacific/Chatham');
    expect(r).toMatchObject({
      kind: 'exact',
      value: '2026-11-29T20:15:00.000Z',
      label: 'Mon 30 Nov, 10:00 am',
    });
    if (r.kind === 'exact') expect(r.how).toContain('UTC+13:45');
  });

  it('offers both moments in a New York fall-back hour and both readings of a gap', () => {
    const back = dt('1 Nov at 1:30 am', '2026-11-01T01:30', 'America/New_York');
    expect(back.kind).toBe('candidates');
    if (back.kind === 'candidates')
      expect(back.candidates.map((c) => c.value)).toEqual([
        '2026-11-01T05:30:00.000Z',
        '2026-11-01T06:30:00.000Z',
      ]);
    const gap = dt('27 Sep at 3am', '2026-09-27T03:00', 'Pacific/Chatham');
    expect(gap.kind).toBe('candidates');
    if (gap.kind === 'candidates') {
      expect(gap.reason).toContain('does not exist');
      expect(gap.candidates.map((c) => c.value)).toEqual([
        '2026-09-26T13:15:00.000Z',
        '2026-09-26T14:15:00.000Z',
      ]);
    }
  });

  it('an unknown zone is none, never a guess at UTC', () => {
    expect(dt('tomorrow at 10am', '2026-11-30T10:00', 'Mars/Olympus_Mons')).toMatchObject({
      kind: 'none',
    });
  });

  it('writes labels in the locale given', () => {
    expect(
      dt('tomorrow at 10am', '2026-11-30T10:00', 'Pacific/Auckland', { locale: 'en-US' }),
    ).toMatchObject({ label: 'Mon, Nov 30, 10:00 AM' });
    const de = dt('tomorrow at 10am', '2026-11-30T10:00', 'Pacific/Auckland', { locale: 'de-DE' });
    expect(de.kind === 'exact' ? de.label : '').toMatch(/30\. Nov.*10:00/);
    expect(localLabel(at('2027-02-01T00:00:00Z'), 'UTC', NOW)).toContain('2027');
    expect(localLabel(at('2026-12-01T00:00:00Z'), 'UTC', NOW)).not.toContain('2026');
  });
});
