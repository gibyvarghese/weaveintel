# @weaveintel/tools-browser

**Browser and web tools — fetch pages, extract clean content, and drive a real browser — for your agent.**

## Why it exists

Much of what an agent needs lives on the open web, but a raw web page is a cluttered room: ads, menus, scripts, and the one paragraph you actually wanted. These tools tidy that room. They fetch a page, strip it down to readable content, follow a sitemap, or — when a task really needs clicking and typing — open a real Playwright browser and act like a person would. It sits on top of `@weaveintel/tools`, adding a web-shaped toolbelt to the standard one.

This is a **separate, install-it-yourself package on purpose**: driving a real browser drags in `playwright-core`, which is heavy. Keeping it apart means agents that only need lightweight tools don't pay for a browser they'll never launch.

## When to reach for it

Reach for it when your agent needs to read the web or automate a page (log in, click, fill a form). If you only need general-purpose tools (files, math, HTTP), stay with `@weaveintel/tools` and skip the Playwright weight. Automation needs a browser present — check `isBrowserAutomationAvailable()` first.

## How to use it

```ts
import { fetchPage, readability, createBrowserTools } from '@weaveintel/tools-browser';

// One-off: fetch and clean a page
const page = await fetchPage('https://example.com');
const article = readability(page.html ?? '', 'https://example.com');
console.log(article.title, article.textContent);

// Or hand the whole browser toolbelt to your agent
const tools = createBrowserTools();   // Tool[] ready for a ToolRegistry
```

## Safety hooks

`createBrowserTools(options)` and `createAutomationTools(options)` take the shared hooks from
`@weaveintel/tools/ui-safety` (the computer-use tools in `@weaveintel/tools-computer` take the same ones):

- `allowedHosts`: opening, navigating or fetching off the list is refused. Fetch tools follow redirects one hop at a
  time and refuse a hop off the list before fetching it; a browser session aborts main-frame navigations and
  redirects off the list, and a page that still lands off it is cleared and the step refused.
- Effects: open/navigate/snapshot/screenshot/hover/scroll/wait are `read-only`, fill/type/select are `write`, click
  and press are `external-side-effect`. `confirmStep` holds anything not read-only; `describeStep` says what a pending
  step will click or type and on which page.
- Credentials: a password field is never filled from model text; pass `credentialRef` and the host's
  `resolveCredential` fills the secret. Snapshots show password values as `********`.
- Snapshots, screenshots and fetched pages come back marked `untrusted`.

## Browsing as the person

A browser session works an application with the person's own login, so it sees everything they can do there:

- **Session owners.** Every session belongs to `{ tenantId, personId }` (from the call's `tenantId` and `userId`, or
  `sessionOwner(ctx)`). A session id used by anyone else, including the same person in another tenant, is refused
  (`refused: 'not_session_owner'`), by `BrowserPool.require(id, owner)` and again by the tools.
- **Sealed sign-in state.** `BrowserStateStore` is the port for Playwright storage state per tenant + person + host,
  with expiry. `createSealedBrowserStateStore({ seal, unseal, kv | runtime })` keeps it sealed with your seal (it
  refuses to be built without one) and returns nothing once expired. `browser_open` restores the person's state for
  the host (or their `identityProviderHosts` sessions, so SSO lets them straight in); `browser_save_cookies` saves
  it and returns only `{ saved, host, expiresAt }`. Cookie values never reach the model.
- **Sign-in by the person.** `browser_handoff_request` with `kind: 'sign_in'` records a durable handoff
  (`handoffStore`) for the owner, with a `liveView` URL where the person signs in and does MFA themselves.
  `browser_handoff_resume` answers `waiting` until the host calls `markHandoffCompleted` (or
  `completePendingHandoff` in memory), then saves the person's sign-in. The model never types a password.
- Login and SSO steps are `external-side-effect` (held by `confirmStep`); the allowed hosts are checked after them;
  pages come back untrusted.

## What's in the box

| Export | What it does |
| --- | --- |
| `fetchPage(url, opts?)` | Fetch a page's HTML/text |
| `readability(html, url)` | Strip a page down to its readable article |
| `extractContent`, `scrape`, `parseSitemap` | Structured extraction, scraping, sitemap parsing |
| `createBrowserTools(options?)` | Fetch/extract/read tools as `UiTool[]` (`allowedHosts`, `fetchPage`) |
| `createAutomationTools(options?)` | Real-browser click/type/navigate tools (Playwright), with the safety hooks and an injectable `pool` |
| `createBrowserAuthTools(options?)`, `BrowserAuthProvider` | Logged-in browsing (form/cookie/OAuth/SSO, person sign-in handoff), owner-checked |
| `createSealedBrowserStateStore`, `BrowserStateStore`, `SessionOwner` | Sealed sign-in state per tenant + person + host; session owners |
| `createDurableBrowserHandoffStore`, `markHandoffCompleted` | Durable handoffs the person completes |
| `BrowserPool`, `BrowserSession`, `captureSnapshot` | Lower-level session pooling and page snapshots |
| `isBrowserAutomationAvailable()` | Check whether Playwright is installed before automating |

## License

MIT.
