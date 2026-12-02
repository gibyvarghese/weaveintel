# @weaveintel/live-agents-runtime

## 0.2.6

### Patch Changes

- Updated dependencies [d0c607b]
  - @weaveintel/tools@0.4.0
  - @weaveintel/live-agents@0.1.7
  - @weaveintel/tools-computer@0.1.2

## 0.2.5

### Patch Changes

- 5cbd10d: Shared safety hooks for tools that act on pages and screens, and computer use outside the live-agents mesh.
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

- Updated dependencies [164b3fe]
- Updated dependencies [164b3fe]
- Updated dependencies [6820dc8]
- Updated dependencies [739266c]
- Updated dependencies [2f1d09d]
- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [d20ceb5]
- Updated dependencies [9345001]
- Updated dependencies [5cbd10d]
  - @weaveintel/a2a@0.5.0
  - @weaveintel/agents@0.4.0
  - @weaveintel/core@0.4.0
  - @weaveintel/tools@0.3.0
  - @weaveintel/live-agents@0.1.6
  - @weaveintel/tools-computer@0.1.1

## 0.2.4

### Patch Changes

- Updated dependencies [7ea3691]
  - @weaveintel/a2a@0.4.0
  - @weaveintel/agents@0.3.2
  - @weaveintel/tools@0.2.3

## 0.2.3

### Patch Changes

- Updated dependencies [b29c076]
- Updated dependencies [b57835c]
  - @weaveintel/a2a@0.3.0
  - @weaveintel/core@0.3.1
  - @weaveintel/agents@0.3.1

## 0.2.2

### Patch Changes

- Updated dependencies
  - @weaveintel/agents@0.3.0
  - @weaveintel/live-agents@0.1.5

## 0.2.1

### Patch Changes

- Updated dependencies
  - @weaveintel/core@0.3.0
  - @weaveintel/a2a@0.2.1
  - @weaveintel/agents@0.2.2
  - @weaveintel/live-agents@0.1.4
  - @weaveintel/tools@0.2.2

## 0.2.0

### Minor Changes

- 766246e: Harden external MCP tool egress and allow trusted hosts to configure an
  outbound policy for existing private or insecure HTTP endpoints.

### Patch Changes

- Updated dependencies [766246e]
- Updated dependencies [766246e]
  - @weaveintel/a2a@0.2.0
  - @weaveintel/core@0.2.0
  - @weaveintel/agents@0.2.1
  - @weaveintel/live-agents@0.1.3
  - @weaveintel/tools@0.2.1
