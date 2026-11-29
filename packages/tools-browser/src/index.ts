// SPDX-License-Identifier: MIT
/**
 * @weaveintel/tools-browser — Web fetching, extraction, scraping, and browser automation tools
 */
export type { FetchOptions, FetchResult, ExtractedContent, SitemapEntry, ReadabilityResult, ScraperConfig, ScrapedData } from './types.js';
export type { PageSnapshot, SnapshotElement } from './snapshot.js';
export type { BrowserPoolOptions, SessionInfo, OpenOptions } from './automation.js';
export { isBrowserAutomationAvailable } from './automation.js';
export { fetchPage } from './fetcher.js';
export { extractContent } from './extractor.js';
export { readability } from './readability.js';
export { scrape } from './scraper.js';
export { parseSitemap } from './sitemap.js';
export { createBrowserTools, type BrowserToolOptions } from './mcp.js';
export { createAutomationTools, type AutomationToolOptions, type AutomationSessionPool } from './mcp-automation.js';
export { createBrowserAuthTools, setBrowserAuthProvider, getPendingHandoff, resolvePendingHandoff, completePendingHandoff, listPendingHandoffs } from './mcp-auth.js';
export type { BrowserAuthProvider, BrowserAuthToolOptions } from './mcp-auth.js';
export {
  assertSessionOwner,
  BrowserSessionOwnerError,
  createSealedBrowserStateStore,
  ownerFromContext,
  restoreBrowserState,
  sameOwner,
  saveBrowserState,
  type BrowserStateKey,
  type BrowserStateStore,
  type BrowserStorageState,
  type PersonBrowsingOptions,
  type SavedBrowserState,
  type SealedBrowserStateStoreOptions,
  type SessionOwner,
} from './person.js';
export type { BrowserAuthConfig, FormFillAuth, CookieAuth, HeaderAuth, OAuthFlowAuth, SSOPassThroughAuth, WebsiteCredential, HandoffState, HandoffRequest, LoginFormDetection } from './auth-types.js';
export { BrowserPool, BrowserSession } from './automation.js';
export { captureSnapshot, detectLoginForm } from './snapshot.js';

// Convenience aliases
export { fetchPage as weaveFetchPage } from './fetcher.js';
export { readability as weaveReadability } from './readability.js';
export { createBrowserTools as weaveBrowserTools } from './mcp.js';
export { createAutomationTools as weaveAutomationTools } from './mcp-automation.js';
export { createBrowserAuthTools as weaveBrowserAuthTools } from './mcp-auth.js';

// Phase 4 — durable pending-handoff store backed by `runtime.persistence.kv`.
export {
  type DurableBrowserHandoffStore,
  type DurableBrowserHandoffStoreOptions,
  createDurableBrowserHandoffStore,
  markHandoffCompleted,
} from './durable-handoff.js';
