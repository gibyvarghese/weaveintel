# @weaveintel/tools

**One tool library, many integrations — pay only for what you import.** A core tool registry (risk
classification, network guard, health tracking, policy) plus ready-made integrations — Gmail, Google
Calendar/Drive, Slack, IMAP/Outlook, Dropbox/OneDrive, market & alternative data, news, a webhook and a
file-watcher — each behind its own **subpath import** so nothing you don't use ends up in your bundle.

## Why it's one package (the plain version)

This used to be ~20 tiny packages (`@weaveintel/tools-gmail`, `@weaveintel/tools-slack`, …). That is a lot
of packages to publish, version, and discover for what is really one library. So they are now **subpaths**
of a single package. The trick that makes this safe is **tree-shaking**: because the package is marked
side-effect-free and each integration lives behind its own entry point, importing `@weaveintel/tools/gmail`
pulls in *gmail* — not the market-data feed, not Slack, not the other eighteen. (See the
[webpack tree-shaking guide](https://webpack.js.org/guides/tree-shaking/) and
[npm's `exports`/`sideEffects` docs](https://docs.npmjs.com/files/package.json/) for the mechanism.) A test
in this package bundles a single subpath and *proves* the isolation, so it can't silently regress.

## When to reach for it

- **The root** `@weaveintel/tools` — when you're building a tool registry: register tools, classify their
  risk, gate them by policy, guard their network access, track their health.
- **A subpath** `@weaveintel/tools/<name>` — when you want a specific ready-made integration.
- **Heavy or niche integrations stay separate packages** on purpose: `@weaveintel/tools-browser` (drags in
  Playwright) and `@weaveintel/tools-enterprise` (a large, distinct-audience bundle). Import those by their
  own name.

## How to use it

```ts
// The core registry (lean — no integrations pulled in):
import { createToolRegistry, classifyRisk } from '@weaveintel/tools';

// A specific integration — only gmail's code is bundled:
import { gmailTools } from '@weaveintel/tools/gmail';

// The JSON-schema translator + provider adapters:
import { translate } from '@weaveintel/tools/schema';
```

Mix and match — importing `@weaveintel/tools/slack` and `@weaveintel/tools/marketdata` bundles exactly
those two, nothing else.

## Hundreds of tools: deferred tools and `find_tools`

An agent allowed 400–800 tools (a whole connector pack) should not be handed every definition. Wrap the registry
of **allowed** tools; past the direct limit (default 15) the model is offered only `find_tools({ query, limit? })`
plus any tools you mark always-loaded. A search ranks the allowed tools — words over name, description and
parameter names, fused by rank (RRF) with an optional injected `embed` — and **loads** the matches, so they appear
in `list()` / `toDefinitions()` / `get()` for the next step. Only the allowed set is searched: a tool outside it can
never be found, loaded or called. `find_tools` answers names with one-line descriptions.

```ts
import { createDeferredToolRegistry, FIND_TOOLS } from '@weaveintel/tools';

const tools = createDeferredToolRegistry(allowedTools, {
  directLimit: 15,                 // the default
  alwaysLoaded: ['get_record'],    // offered even while the rest are deferred
  embed,                           // optional: (texts) => Promise<number[][]>; words alone when absent or failing
});
tools.toDefinitions();             // [find_tools, get_record]
await tools.find('close a support case');   // what find_tools does: ranks and loads
tools.get('close_case');           // now defined
```

The allowed set is read once, when you wrap. A tool you `register()` on the wrapper is yours and always offered.
The agent loop must rebuild the tool definitions it sends each step for found tools to be offered.

## Record references: the provenance guard

A model can be talked into acting on a record it never looked at — a guessed id, or one written inside untrusted
text. Mark the inputs that hold record references with `x-reference` (or `referenceProperty`), then wrap the
registry: before a tool with a side effect runs, every reference input (every item, for an array) must equal a
value the run has **seen**. A refused call never reaches the tool; the model gets a recoverable message
(`isError`, `metadata.code: 'VALUE_NOT_SEEN'`).

```ts
import { weaveTool } from '@weaveintel/core';
import { createProvenanceGuardedRegistry, referenceProperty, provenanceProblem, type SeenValue } from '@weaveintel/tools';

const closeCase = weaveTool({
  name: 'close_case', riskLevel: 'write', description: 'Close a support case.',
  parameters: { type: 'object', properties: { case_id: referenceProperty({ type: 'string' }, 'case') } },
  execute: async (args) => '...',
});

const seen: SeenValue[] = [];               // also push values you resolved, and what the person typed
const guarded = createProvenanceGuardedRegistry(registry, {
  seen: () => seen,
  onSeen: (values) => seen.push(...values), // what successful reads showed (ids, with labels and tables)
});
provenanceProblem(closeCase.schema, { case_id: 'C-42' }, seen);  // the pure check
```

The effect comes from core's `riskLevel`, which **you** set from your own catalogue, never from a remote hint:
`'read-only'` reads (never checked; its result feeds `onSeen`), `'external-side-effect'` sends, and `'write'`,
`'destructive'`, `'privileged'`, `'financial'` write. A tool with no `riskLevel` is checked like a write. Pass
`effectOf` to answer from your own data instead. The wrapper reads its inner registry live, so it composes with
`createDeferredToolRegistry` in either order: tools that `find_tools` loads are guarded too.

Tool results are not fenced here: `@weaveintel/agents` already quarantines every tool result before it reaches the
model.

## The subpaths

| Import | What it is |
|---|---|
| `@weaveintel/tools` | Core registry: risk classification, policy, network guard, health tracking. |
| `@weaveintel/tools/schema` | Tool JSON-schema types + the OpenAI/Anthropic/Google adapter translators. |
| `@weaveintel/tools/http` | A guarded HTTP client for building tools. |
| `@weaveintel/tools/time` | Timers / stopwatch tools. |
| `@weaveintel/tools/search` | Web-search tools. |
| `@weaveintel/tools/gmail`, `/gcal`, `/gdrive` | Google Workspace (mail, calendar, drive). |
| `@weaveintel/tools/imap`, `/outlook`, `/outlook-cal`, `/onedrive` | Mail + Microsoft 365. |
| `@weaveintel/tools/dropbox`, `/slack`, `/webhook`, `/filewatch` | Files, chat, webhooks, file-watching. |
| `@weaveintel/tools/news`, `/social` | News + social feeds. |
| `@weaveintel/tools/marketdata`, `/altdata`, `/broker` | Market data, alternative data, broker execution. |

Each subpath keeps its own tests. Domain-specific verticals (e.g. a Kaggle-competition toolkit, a StatsNZ
MCP server) live in `examples/verticals/`, not here.

## License

MIT.
