/**
 * Example: turning a person's words into exact values, never invented ones
 *
 * `@weaveintel/extraction` resolves "today morning at 10" into an instant in the person's zone, "my laptop" into one
 * of the records they can see, and "p1" into one choice of a field. When it is not sure it answers candidates for the
 * person to pick from; when nothing fits it answers none. The record ports here are plain in-memory functions
 * (LOCAL HELPERS, not from a package); in a product they are the host's own reads as the person and its vector index.
 *
 * Run: npx tsx examples/packages/extraction-resolve.ts
 */
import assert from 'node:assert/strict';
import { weaveContext } from '@weaveintel/core';
import {
  resolveChoice,
  resolveDateTime,
  resolveRecord,
  resolveValueTool,
  wallClockToInstants,
  type RecordHit,
  type RecordPorts,
  type ResolvedValue,
} from '@weaveintel/extraction';

// A fixed now: Sun 29 Nov 2026, 08:00 in Auckland.
const now = Date.parse('2026-11-28T19:00:00Z');

// ─── 1. Dates and times ─────────────────────────────────────────────────────────────────────────────────────
// The model reads the phrase as a wall clock; the code checks it against the words and converts it in the zone.
const morning = resolveDateTime({
  phrase: 'today morning at 10',
  normalised: '2026-11-29T10:00',
  now,
  zone: 'Pacific/Auckland',
  kind: 'date_time',
});
assert.deepEqual(
  [morning.kind, morning.kind === 'exact' && morning.value],
  ['exact', '2026-11-28T21:00:00.000Z'],
);
// The same words in Kolkata (UTC+5:30) are a different instant.
const kolkata = resolveDateTime({
  phrase: 'today morning at 10',
  normalised: '2026-11-29T10:00',
  now,
  zone: 'Asia/Kolkata',
  kind: 'date_time',
});
assert.equal(kolkata.kind === 'exact' && kolkata.value, '2026-11-29T04:30:00.000Z');
// "next Friday" can mean two days: the person picks.
const friday = resolveDateTime({
  phrase: 'next Friday at 10am',
  normalised: '2026-12-04T10:00',
  now,
  zone: 'Pacific/Auckland',
  kind: 'date_time',
});
assert.equal(friday.kind, 'candidates');
// A wall clock in New York's fall-back hour names two instants.
assert.equal(wallClockToInstants('2026-11-01T01:30', 'America/New_York').length, 2);

// ─── 2. Records, read as the person ─────────────────────────────────────────────────────────────────────────
const ASSETS: RecordHit[] = [
  { id: 'a1', label: 'Dell Latitude laptop', score: 0.9 },
  { id: 'a2', label: 'HP EliteBook laptop', score: 0.9 },
];
const owner: Record<string, string> = { a1: 'mere', a2: 'sam' };
// LOCAL HELPER: in-memory ports standing in for the host's reads and vector index.
const ports: RecordPorts = {
  exactLookup: async () => [],
  meaningSearch: async () => ASSETS,
  lexicalSearch: async (_table, words) =>
    ASSETS.filter((a) => a.label.toLowerCase().includes(words.toLowerCase())),
  belongsTo: (row, person) => owner[row.id] === person,
};
// Without "my", two laptops tie: candidates.
assert.equal((await resolveRecord({ words: 'laptop', table: 'asset', ports })).kind, 'candidates');
// "my laptop" for Mere: the only one of hers.
const mine = await resolveRecord({
  words: 'my laptop',
  table: 'asset',
  ports,
  context: { person: 'mere' },
});
assert.equal(mine.kind === 'exact' && mine.value, 'a1');

// ─── 3. A field's choices ───────────────────────────────────────────────────────────────────────────────────
const PRIORITY = [
  { value: '1', label: 'Critical', synonyms: ['P1'] },
  { value: '2', label: 'High' },
];
assert.equal(resolveChoice({ words: 'p1', options: PRIORITY }).kind, 'exact');
assert.equal(resolveChoice({ words: 'banana', options: PRIORITY }).kind, 'none');

// ─── 4. The tool a model calls ──────────────────────────────────────────────────────────────────────────────
const seen: ResolvedValue[] = [];
const tool = resolveValueTool({
  now: () => now,
  zoneOf: () => 'Pacific/Auckland',
  recordPortsFor: (ctx) => (ctx.userId === undefined ? undefined : ports),
  personOf: (ctx) => ctx.userId,
  onSeen: (v) => {
    seen.push(v);
  },
});
const out = await tool.invoke(weaveContext({ userId: 'mere', tenantId: 't1' }), {
  name: 'resolve_value',
  arguments: { kind: 'record', table: 'asset', words: 'my laptop' },
});
assert.match(out.content, /^Use a1/);
assert.deepEqual(
  seen.map((s) => s.value),
  ['a1'],
);

console.log('extraction-resolve: all assertions passed');
