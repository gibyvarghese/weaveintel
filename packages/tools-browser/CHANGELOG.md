# @weaveintel/tools-browser

## 0.3.1

### Patch Changes

- Updated dependencies [d0c607b]
  - @weaveintel/tools@0.4.0

## 0.3.0

### Minor Changes

- fbf3b11: Browse an application as the person, with their own login.
  - **Session owners.** Sessions belong to `{ tenantId, personId }` (`SessionOwner`, from the call's tenant and user or
    `sessionOwner(ctx)`). `BrowserPool.open(url, { owner, storageState })`; `BrowserPool.require(id, owner)` refuses a
    session to anyone else (`BrowserSessionOwnerError`), and every automation and auth tool checks the owner again
    (`refused: 'not_session_owner'`).
  - **Sealed sign-in state.** New port `BrowserStateStore` (get / put / delete per tenant + person + host, with expiry)
    and `createSealedBrowserStateStore({ seal, unseal })`, which never stores plain text and never returns expired
    state. `browser_open` restores the person's state (or their `identityProviderHosts` sessions for SSO);
    `saveBrowserState` / `restoreBrowserState` for hosts.
  - **Breaking for `browser_save_cookies`:** it no longer returns cookie values. It saves sealed through the store and
    returns `{ saved, host, expiresAt }`; with no store configured it refuses.
  - **Person sign-in handoff.** `createBrowserAuthTools(options)` takes `pool`, `handoffStore` (durable), `liveView`,
    `stateStore`, `authProvider` and the safety hooks. `browser_handoff_request` takes `kind: 'sign_in' | 'assist'` and
    records the owner, status and live-view URL (the screenshot stays out of the model's output);
    `browser_handoff_resume` answers `waiting` until the host calls `markHandoffCompleted` (or
    `completePendingHandoff`), refuses another person or session, and saves the person's sign-in after a `sign_in`.
  - Auth tools are `UiTool`s: login and SSO are `external-side-effect` (held by `confirmStep`), the allowed hosts are
    checked after them, and page content is marked untrusted.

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
- Updated dependencies [9345001]
- Updated dependencies [5cbd10d]
  - @weaveintel/core@0.4.0
  - @weaveintel/tools@0.3.0

## 0.2.0

### Minor Changes

- 1ca2649: New subpath `@weaveintel/tools-browser/steps` for doing in a browser what no API can, from steps written as data. `runSteps` carries out `goto`, `fill`, `choose`, `pick` (typeahead), `check`, `click`, `expect` and `read` steps, plus `fillForm`, which turns a person's answered questions into steps by kind. Fields are found by their visible label, buttons by name and options by text, so connector packs name no selectors. Every run is held to allowlisted hosts (checked after each click too) and a step limit. It never types a credential-shaped value and logs each step for evidence. `playwrightDriver(page)` finds fields by accessible label and handles typeahead controls that hide their input behind an off-screen focusser.

## 0.1.3

### Patch Changes

- Updated dependencies
  - @weaveintel/core@0.3.0
  - @weaveintel/tools@0.2.2

## 0.1.2

### Patch Changes

- Updated dependencies [766246e]
  - @weaveintel/core@0.2.0
  - @weaveintel/tools@0.2.1
