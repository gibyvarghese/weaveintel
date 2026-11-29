---
'@weaveintel/tools-browser': minor
---

Browse an application as the person, with their own login.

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
