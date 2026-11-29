---
'@weaveintel/tools': minor
'@weaveintel/tools-browser': minor
'@weaveintel/live-agents-runtime': patch
---

Shared safety hooks for tools that act on pages and screens, and computer use outside the live-agents mesh.

- `@weaveintel/tools`: new subpath `@weaveintel/tools/ui-safety` with `isHostAllowed`/`assertHostAllowed`
  (exact hosts and `*.` wildcards), `isPasswordField`, `looksLikeSecret`, `assertModelTextTypable`,
  `resolveCredentialRef`, `untrustedOutput`, `defineUiTool` (a `UiTool` with `effectOf` and `describeStep`, holding
  non-read-only calls through `confirmStep`), `describePendingStep` and `UiSafetyRefusal`.
- `@weaveintel/tools-browser`: `createBrowserTools(options)` and `createAutomationTools(options)` take `allowedHosts`
  (fetch redirects checked hop by hop; browser main-frame navigations and redirects off the list aborted, and the page
  checked after every step), `confirmStep`, `resolveCredential` (`credentialRef` on fill/type; model text into a
  password field is refused) and an injectable `pool`/`fetchPage`. Every tool declares `riskLevel`. Snapshots,
  screenshots and fetched pages are marked `untrusted`; snapshots mask password values. `BrowserPool.open(url,
  { allowedHosts })`; `scrape` and `parseSitemap` take an optional fetch. Output changes: results carry an `untrusted`
  key, and `browser_sitemap` returns `{ entries }` instead of a bare array.
- `@weaveintel/live-agents-runtime`: the computer-use registry and model wrapper moved to the new
  `@weaveintel/tools-computer` (0.1.0) and are re-exported unchanged; the moved tools now declare `riskLevel`, mark
  screenshots untrusted and refuse secret-shaped text in `type`. This also fixes a missing runtime dependency on
  `@weaveintel/provider-anthropic` (it was a devDependency).

examples: none @weaveintel/live-agents-runtime — internal move, its API is unchanged (examples/packages/tools-computer.ts shows the moved tools)
