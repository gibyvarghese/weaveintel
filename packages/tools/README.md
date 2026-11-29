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

## The subpaths

| Import | What it is |
|---|---|
| `@weaveintel/tools` | Core registry: risk classification, policy, network guard, health tracking. |
| `@weaveintel/tools/schema` | Tool JSON-schema types + the OpenAI/Anthropic/Google adapter translators. |
| `@weaveintel/tools/actions` | Governed actions as tools: one catalogue entry becomes a model tool and an MCP door tool (see below). |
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

## Governed actions as tools (`@weaveintel/tools/actions`)

A platform that runs every action through one governed path (permission, approval, audit) can offer those actions
as tools without writing a tool per surface. Hand the action catalogue's entries (a descriptor with its JSON Schema,
joined with its governance labels) to:

- `actionTools(entries, { dispatch, rows })`: model tools for an in-app assistant (or `surface: 'ui'` for buttons).
- `buildActionManifest(entries, { dispatch, scopes, neverExpose })`: the MCP door, ready for `weaveMcpEndpoint`.

```ts
import { actionTools, buildActionManifest } from '@weaveintel/tools/actions';

const dispatch = (call) => spine.run(call.action, call.actionVersion, call.params, actorFrom(call.ctx));
const { tools, skipped } = actionTools(catalogue, { dispatch, rows });
const manifest = buildActionManifest(catalogue, {
  dispatch,
  scopes: { read: ['records.read'], write: ['records.write'], destructive: ['records.write', 'records.delete'], external: ['notices.send'] },
  neverExpose: ['app.credential'],
});
```

- **Names every provider accepts.** `sw.records.update` becomes `sw_records_update`: a letter first, then letters,
  digits, `_` or `-`, at most 64. A dotted tool name makes Anthropic answer HTTP 400.
- **Never wider than the caller.** The action and version are fixed per tool; each call reaches `dispatch` with the
  caller's own context, and a context with no caller is refused before anything is dispatched. Refusals come back as
  tool errors; nothing throws.
- **Configuration as data.** A row of kind `action` can rename a tool, rewrite its description, pin a version range,
  switch it off, keep it off the MCP door (`exposed: false`) or add scopes. Row scopes are added to the tier's scopes,
  never used instead of them.
- **Graceful.** An entry that cannot be a tool (it streams, has no model-facing description, its name clashes) is left
  out and listed in `skipped` with the reason.

Runnable: [`examples/packages/tools-actions.ts`](../../examples/packages/tools-actions.ts).

## License

MIT.
