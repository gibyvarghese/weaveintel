// SPDX-License-Identifier: MIT
// ============================================================================
// Wall clocks and instants in an IANA time zone, with Intl only
// ============================================================================
//
// A wall clock (`YYYY-MM-DDTHH:MM`) names zero, one or two instants in a zone: none in the hour the clocks skip,
// two in the hour they repeat. Offsets are read from Intl at the instant itself, so whole-hour, half-hour and
// 45-minute zones (Asia/Kolkata, Asia/Kathmandu, Pacific/Chatham) and 30-minute clock changes (Australia/Lord_Howe)
// all work. Precision is one minute.

const MIN = 60_000;
const DAY_MS = 86_400_000;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (f === undefined) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    });
    formatters.set(zone, f);
  }
  return f;
}

/** Is this an IANA zone Intl knows? @public */
export function isTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone === '') return false;
  try {
    formatterFor(zone);
    return true;
  } catch {
    return false;
  }
}

const two = (n: number): string => String(n).padStart(2, '0');

/** The wall clock `YYYY-MM-DDTHH:MM` of an instant (ms) in a zone. @public */
export function instantToWallClock(instant: number, zone: string): string {
  const parts: Record<string, string> = {};
  for (const p of formatterFor(zone).formatToParts(new Date(instant))) parts[p.type] = p.value;
  const hour = parts['hour'] === '24' ? '00' : (parts['hour'] ?? '00');
  const year = (parts['year'] ?? '').padStart(4, '0');
  return `${year}-${parts['month']}-${parts['day']}T${hour}:${parts['minute']}`;
}

/** Minutes the zone is ahead of UTC at an instant (Kolkata: 330; New York in winter: -300). @public */
export function zoneOffsetMinutes(instant: number, zone: string): number {
  const m = Math.floor(instant / MIN) * MIN;
  return Math.round((Date.parse(`${instantToWallClock(m, zone)}:00Z`) - m) / MIN);
}

/** "UTC+5:30", "UTC-5", "UTC+13:45". @public */
export function zoneOffsetText(instant: number, zone: string): string {
  const o = zoneOffsetMinutes(instant, zone);
  const a = Math.abs(o);
  return `UTC${o < 0 ? '-' : '+'}${Math.floor(a / 60)}${a % 60 === 0 ? '' : `:${two(a % 60)}`}`;
}

const WALL = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;

/**
 * Every instant (ms, ascending) a wall clock `YYYY-MM-DDTHH:MM` names in a zone: one normally, none in a skipped
 * hour, two in a repeated hour. The zone's offsets a day either side are tried, so any clock change is seen.
 * @public
 */
export function wallClockToInstants(wall: string, zone: string): number[] {
  if (!WALL.test(wall)) return [];
  const asIfUtc = Date.parse(`${wall}:00Z`);
  if (Number.isNaN(asIfUtc)) return [];
  const offsets = new Set([
    zoneOffsetMinutes(asIfUtc - DAY_MS, zone),
    zoneOffsetMinutes(asIfUtc, zone),
    zoneOffsetMinutes(asIfUtc + DAY_MS, zone),
  ]);
  const out = new Set<number>();
  for (const o of offsets) {
    const t = asIfUtc - o * MIN;
    if (instantToWallClock(t, zone) === wall) out.add(t);
  }
  return [...out].sort((a, b) => a - b);
}

/** What a wall clock is in a zone: `ok` (one instant), `repeated` (two) or `skipped` (none; the two nearest readings). @public */
export type WallClockReading =
  | { readonly kind: 'ok'; readonly instant: number }
  | { readonly kind: 'repeated'; readonly instants: readonly [number, number] }
  | { readonly kind: 'skipped'; readonly earlier: number; readonly later: number };

/**
 * Read a wall clock in a zone. A skipped time is read once with the offset in force before the change and once with
 * the offset after it; `earlier` and `later` are those two instants in time order (in a one-hour spring-forward gap,
 * 02:30 becomes 01:30 and 03:30 on the clock as it really ran).
 * Undefined for a malformed wall clock.
 * @public
 */
export function readWallClock(wall: string, zone: string): WallClockReading | undefined {
  if (!WALL.test(wall)) return undefined;
  const at = wallClockToInstants(wall, zone);
  if (at.length === 1) return { kind: 'ok', instant: at[0] as number };
  if (at.length >= 2)
    return { kind: 'repeated', instants: [at[0] as number, at[at.length - 1] as number] };
  const asIfUtc = Date.parse(`${wall}:00Z`);
  if (Number.isNaN(asIfUtc)) return undefined;
  const before = asIfUtc - zoneOffsetMinutes(asIfUtc - DAY_MS, zone) * MIN;
  const after = asIfUtc - zoneOffsetMinutes(asIfUtc + DAY_MS, zone) * MIN;
  return { kind: 'skipped', earlier: Math.min(before, after), later: Math.max(before, after) };
}
