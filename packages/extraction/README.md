# @weaveintel/extraction

**Runs a document through a pipeline of stages that pull structured data out of messy text — metadata, language, entities, tables, code, tasks, and timelines.**

## Why it exists

A raw document is just a wall of text to a machine — the names, dates, action items, and tables are all in there, but tangled together. Getting them out is like sorting a box of loose paperwork: you don't do it in one sweep, you make passes — first pull the addresses, then the dates, then the invoices. This package is that stack of sorting passes: a configurable pipeline where each stage extracts one kind of structure and hands the growing result to the next, so you turn free text into fields you can actually use.

## When to reach for it

Reach for it to convert unstructured or semi-structured documents into typed results: parsing uploads, mining transcripts for tasks and dates, pulling tables out of reports, or building a knowledge graph of who-relates-to-whom. Compose only the stages you need. If instead you want to *search* a document corpus to answer questions, that's `@weaveintel/retrieval`; extraction is about pulling fields *out*, not fetching passages to read.

## How to use it

```ts
import {
  createDocumentTransformPipeline,
  createMetadataStage,
  createEntityStage,
} from '@weaveintel/extraction';

const pipeline = createDocumentTransformPipeline({
  id: 'intake',
  name: 'Document intake',
  stages: [createMetadataStage(), createEntityStage()],
});

const result = await pipeline.run({ content: reportText, mimeType: 'text/plain' });
console.log(result.metadata, result.entities);
```

## What's in the box

- **Pipeline** — `createDocumentTransformPipeline`, `createEmptyResult`.
- **Stages** — `createMetadataStage`, `createLanguageStage`, `createEntityStage`, `createTableStage`, `createCodeStage`, `createTaskStage`, `createTimelineStage` (each a composable `StageProcessor`).
- **Knowledge graph** — LLM-backed entity/relation extraction for building a notes knowledge graph.
- **Auto-fill** — AI database-column auto-fill with citations.

## License

MIT.

## File understanding (0.2.0)

`createFileUnderstanding` takes a file's bytes to a checked result: a normalised document (pages, tables,
attachments, metadata), an optional classification, and optional extracted values, each with a quote, a page, a
confidence and provenance. Nothing is written anywhere: the result is a suggestion for a person to confirm.

```ts
import { createFileUnderstanding, createModelFieldExtractor, createModelClassifier } from '@weaveintel/extraction';
import { createHeuristicInjectionSignal } from '@weaveintel/guardrails';

const fu = createFileUnderstanding({
  pipelineVersion: '2026-11-13',
  extractor: createModelFieldExtractor(claude),   // any core Model; NO tools are ever offered
  classifier: createModelClassifier(claude),
  injectionSignal: createHeuristicInjectionSignal(),
});
const result = await fu.understand(ctx, { bytes, declaredMimeType }, {
  tenantId,
  fields: [{ name: 'total', type: 'number', required: true }],          // data, e.g. from a dictionary
  labels: { types: [{ id: 'invoice', description: 'A bill to pay' }] },  // data
});
```

**Ports** (swap engines by configuration): `DocumentParser`, `Ocr`, `VisionReader`, `SpeechToText`,
`FieldExtractor`, `DocumentClassifier`, `Embedder`, `ResultCache`.

**In-house readers** (no package): PDF text layer (basic: Flate, object streams, ToUnicode), DOCX and XLSX (ZIP
via `node:zlib` with zip-bomb limits, XML with DOCTYPE refused), e-mail (MIME, RFC 2047/2231, nested parts,
depth caps), text, CSV and HTML. **Adapters taking the library by injection** (no dependency): `pdfjs-dist`
(`createPdfJsParser`), `postal-mime` (`createPostalMimeParser`). **Self-hosted engine over HTTP**:
docling-serve (`createDoclingServeEngine`, the host passes its guarded `fetch`).

**Hidden content** is kept out of what the model sees and reported: hidden Word runs, white or tiny text,
comments, deleted tracked changes, hidden sheets/rows/columns, invisible PDF text (render mode 3, white fill,
sub-1pt), invisible HTML, zero-width and Unicode tag characters, and PDF text-layer text that OCR did not see.

**Validation**: values are normalised to their type, checked against enum, pattern and length, their quote is
looked up as an exact string in the document (and in OCR text when an OCR engine is configured), instruction-like
values are flagged, and host validation hooks run last. Each problem lowers the confidence and is listed.

**Spreadsheets**: `mapColumns` maps columns by exact name or alias, then embedding similarity, and asks a model
only about the ambiguous ones, choosing from a fixed list of fields and transforms; `applyMapping` applies it in
code to every row with row-level errors.

**Cache keys**: `resultCacheKey` = tenant + SHA-256 of the bytes + pipeline, schema and model versions. The
tenant is required and comes first.

**Tests**: `createStandInModel`, `createStandInEmbedder`, `createStandInOcr`, `createStandInVision`,
`createStandInSpeech` are deterministic and make no network calls.

## File sources: links and cloud drives

A `FileSource` fetches a file as one identity — `user` (the person's own token; ideally an on-behalf-of
exchange of their sign-in, see `createOnBehalfOfTokenProvider`), `service` (a configured connection) or
`anonymous` — and returns **bytes**, the name, size, version, source URL, the source's permissions normalised
(`sourceAcl`), and `fetchedAs`. Put sources in a `createSourceResolver([...])`; it refuses refs whose origin is
`document`: **a link found inside a file is never fetched automatically**.

All sources go through `createGuardedTransport`: https only, public addresses only (checked inside the
connection's DNS lookup, so no rebinding window), every redirect hop checked, credentials dropped when a
redirect leaves the origin, size and time limits.

| Source | Refs | Identity | List | Changes | ACL | Live access check |
|---|---|---|---|---|---|---|
| `createUrlSource` | https links | anonymous, or per-domain credentials (data) | no | no | no | no |
| `createGraphSource` (OneDrive, SharePoint) | any sharing link, `graph:drives/{d}/items/{i}` | user: delegated (OBO); service: app-only **Sites.Selected** | yes | delta | yes | yes |
| `createGoogleDriveSource` | Drive/Docs/Sheets/Slides links, `gdrive:{id}` | user OAuth; service account that is a member of chosen shared drives | yes | changes.list | yes | yes |
| `createDropboxSource` | shared links, `dropbox:{id or path}` | user OAuth; team token + selected member | yes | list_folder cursor | members | no |
| `createBoxSource` | shared links, `box:{id}` | user OAuth; service account collaborated on folders | yes | no (needs enterprise events) | collaborations | yes |
| `createMcpFileSource` | a configured prefix or host | whatever the MCP server uses | no | no | no | no |
| `createICloudLinkSource` | icloud.com links | anonymous | no | no | no | no |

**iCloud Drive:** Apple offers **no public server API** to read a person's iCloud Drive (CloudKit Web Services
reach only an app's own containers). Two paths are supported, and only these: a public iCloud share link that
serves the file itself (most serve a web page, which is refused with an explanation), or the person downloads the
file in Files or Finder and uploads it.

The base URLs are configurable (national clouds, tests); the tests run every adapter against localhost stand-ins.

## Resolving values

An agent that fills in a form for a person must never write an id, a moment or a choice it made up. The `resolve`
module turns the person's words into an exact value with measured confidence, or a short list for the person to pick
from, or nothing. Every resolver answers a `Resolution`:

- `{ kind: 'exact', value, label, how }` — one value, the words to say back ("Sun 29 Nov, 10:00 am"), how it matched;
- `{ kind: 'candidates', candidates: [{ value, label, why }], reason }` — ask the person; never pick silently;
- `{ kind: 'none', reason }` — ask rather than guess.

Confidence comes from counts and score gaps, never from what a model says about itself, and a value can only come
from the clock and zone given, a row a port returned, or the list of choices given.

```ts
import { resolveDateTime, resolveRecord, resolveChoice, resolveValueTool } from '@weaveintel/extraction';

// Dates and times: the model supplies its wall-clock reading; the words are checked against it, then it is
// converted in the person's IANA zone (DST gaps and overlaps, Asia/Kolkata, Pacific/Chatham, ...).
resolveDateTime({ phrase: 'today morning at 10', normalised: '2026-11-29T10:00', now: Date.now(), zone: 'Pacific/Auckland', kind: 'date_time' });
// -> { kind: 'exact', value: '2026-11-28T21:00:00.000Z', label: 'Sun 29 Nov, 10:00 am', how: '... (Pacific/Auckland, UTC+13)' }
resolveDateTime({ phrase: 'next Friday at 10am', normalised: '2026-12-04T10:00', now, zone, kind: 'date_time' });
// -> candidates: Fri 4 Dec and Fri 11 Dec

// Records: every port reads AS THE PERSON. The host binds them to its own reads and its vector index.
await resolveRecord({
  words: 'my laptop',
  table: 'asset',
  ports: {
    exactLookup: (table, token) => rowsWithNumber(table, token),      // "INC0012345", an asset tag, a uuid
    meaningSearch: (table, words, k) => vectorIndex.nearest(table, words, k), // optional; may throw (unavailable)
    lexicalSearch: (table, words, k) => wordSearch(table, words, k),
    belongsTo: (row, person) => isAssignedTo(row.id, person),           // for "my ..."
  },
  context: { person: userId },
});

// Choices of a field: value, label, synonym, then fuzzy (exact only when one is close).
resolveChoice({ words: 'p1', options: [{ value: '1', label: 'Critical', synonyms: ['P1'] }, { value: '2', label: 'High' }] });

// One tool for the model, dispatching by kind (date_time | date | record | person | group | choice).
const tool = resolveValueTool({ now: Date.now, zoneOf: (ctx) => zoneFor(ctx), recordPortsFor: (ctx) => portsFor(ctx), onSeen: (v) => provenance.add(v) });
```

**Dates.** Exact formats (`now`, an ISO instant with an offset, `2026-11-30 14:00`, "in 2 hours") need no model.
Otherwise the model's `normalised` wall clock is validated against the phrase's own numbers and day words. Candidates
when the phrase is open (no hour, "this morning", "next Friday", "end of day", near midnight with no day named), when
the clocks skip or repeat that time, or when the reading disagrees with the words; `none` outside `windowDays`, for an
unknown zone, or when no time was said. Labels are written with Intl (`labels: { locale, hour12 }`, default `en-GB`,
12-hour). Zone helpers: `isTimeZone`, `instantToWallClock`, `wallClockToInstants`, `readWallClock`,
`zoneOffsetMinutes`, `zoneOffsetText`.

**Records.** An id or number in the words short-circuits to `exactLookup` (only a row that carries it counts);
otherwise meaning and word search are fused by reciprocal rank, and the top row is exact only when it leads by
`minGap` and shares a word with what was said. With "my ...", the person's own rows decide: one is exact, two or more
are candidates, none of theirs is never exact.

**The tool** answers text the model reads ("Use <value> ... tell the person what you understood", "Ask the person to
pick one of these", "Nothing exact ... do not guess") with the `Resolution` in `metadata.resolution`, and reports each
exact value through `onSeen`. It carries no UI shape; the host renders candidates however it likes. Thresholds are
`ResolveOptions` (defaults `RESOLVE_DEFAULTS`).
