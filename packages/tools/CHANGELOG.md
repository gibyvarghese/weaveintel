# @weaveintel/tools

## 0.4.0

### Minor Changes

- d0c607b: `@weaveintel/tools/actions`: governed actions as tools, from one catalogue.
  - `actionTool(entry, { dispatch })` / `actionTools(entries, { dispatch, rows, select })`: an action catalogue entry
    (a descriptor with its JSON Schema, joined with its overlay: risk tier, approval policy, model hint) becomes a model
    tool. Each call goes to the host's `dispatch` with the caller's own context, the action and version fixed per tool;
    a context with no caller is refused before dispatch; refusals come back as tool errors.
  - Tool names are provider-safe (`actionToolName`, `isProviderSafeToolName`): `sw.records.update` becomes
    `sw_records_update`, at most 64 characters, accepted by Anthropic, OpenAI and Gemini.
  - Catalogue rows of the new tool kind `action` (`ACTION_TOOL_KIND`, `ActionToolRow`) rename, describe, pin a version
    range, switch off, keep off the MCP door or add scopes, as data.
  - `buildActionManifest(entries, { dispatch, scopes, neverExpose })`: one MCP tool per action with the OAuth scopes
    its risk tier needs (row scopes are added, never instead), annotations from the tier, `endpointTools` for
    `weaveMcpEndpoint`, and `visibleTo(scopes)` with the manifest hash of what a token is shown.

## 0.3.0

### Minor Changes

- 9345001: Deferred tools and tool search: `createDeferredToolRegistry` wraps a registry of allowed tools and, past a direct limit (default 15), offers only `find_tools({ query, limit? })` plus always-loaded tools; a search ranks the allowed tools (words over name, description and parameter names, fused by rank with an optional injected `embed`) and loads the matches for the next step. A tool outside the allowed set can never be found. Also `rankTools`, `fuseToolRankings`, `toolSearchTokens`.

  Provenance guard: `createProvenanceGuardedRegistry` / `createProvenanceGuardedTool` refuse a side-effecting call whose record-reference inputs (`x-reference` on the property, `referenceProperty` helper; arrays checked item by item) are not values the run has seen, with a recoverable model-readable message. Reads feed `onSeen` (`seenValuesOf`). The effect comes from the host-set `riskLevel` (`toolEffectOf`: `external-side-effect` sends). The pure check is `provenanceProblem`.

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

### Patch Changes

- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [d20ceb5]
  - @weaveintel/core@0.4.0
  - @weaveintel/mcp-client@0.1.5
  - @weaveintel/mcp-server@0.3.1
  - @weaveintel/resilience@0.1.4

## 0.2.3

### Patch Changes

- Updated dependencies [0d4427a]
  - @weaveintel/mcp-server@0.3.0

## 0.2.2

### Patch Changes

- Updated dependencies
  - @weaveintel/core@0.3.0
  - @weaveintel/mcp-client@0.1.3
  - @weaveintel/mcp-server@0.2.2
  - @weaveintel/resilience@0.1.3

## 0.2.1

### Patch Changes

- Updated dependencies [766246e]
  - @weaveintel/core@0.2.0
  - @weaveintel/mcp-client@0.1.2
  - @weaveintel/mcp-server@0.2.1
  - @weaveintel/resilience@0.1.2

## 0.2.0

### Breaking (fail-closed defaults)

- A tool that declares no `riskLevel` is refused instead of running as `read-only`, and
  `createPolicyEnforcedRegistry` refuses to build (`ToolPolicyConfigError`) when any tool is unlabelled
  (GAPS G-WI-8, platform-architecture §7.4 item 1).
- A call that requires approval — by the policy row **or** the tool's own `schema.requiresApproval` — is
  refused when no `approvalGate` is wired, and the registry refuses to build with such a tool and no
  gate (G-WI-9, §7.4 item 2).
- Built-in MCP connector servers use `callerAssertedMCPContext` (stdio only) instead of reading the
  caller's params themselves (G-WI-10).

### Added

- `assertToolRiskLevels(registryOrTools)` for host start-up checks; `ToolPolicyConfigError`.
- The built-in `time`, `statsnz` and `search` tools are labelled `read-only`.

### Fixed

- Test fixtures broken by the DNS-pinning hardened fetch (core 0.1.2) and a date-bound fixture range.
