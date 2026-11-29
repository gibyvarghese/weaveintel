/**
 * MCP tool definitions for browser tools (fetch, extract, read, scrape, sitemap).
 *
 * All five only read, so each is `read-only`. They take the shared `allowedHosts` hook: the URL and every redirect
 * hop must be on the list (redirects are followed here, one hop at a time, so a hop off the list is never fetched).
 * What they return is page content, marked untrusted.
 */
import type { ToolInput, ToolOutput } from '@weaveintel/core';
import {
  assertHostAllowed,
  defineUiTool,
  untrustedOutput,
  UiSafetyRefusal,
  type UiTool,
  type UiToolSpec,
} from '@weaveintel/tools/ui-safety';
import { fetchPage } from './fetcher.js';
import { extractContent } from './extractor.js';
import { readability } from './readability.js';
import { scrape } from './scraper.js';
import { parseSitemap } from './sitemap.js';
import type { FetchOptions, FetchResult } from './types.js';

const URL_PARAMS = {
  type: 'object',
  properties: {
    url: { type: 'string', description: 'URL to process' },
  },
  required: ['url'],
} as const;

export interface BrowserToolOptions {
  /** Hosts the tools may fetch from (exact, or `*.example.com` for subdomains). Unset: no host limit. */
  readonly allowedHosts?: readonly string[];
  /** Replaces the page fetch (tests, or a host's own transport). Default: `fetchPage`. */
  readonly fetchPage?: (options: FetchOptions) => Promise<FetchResult>;
}

const MAX_REDIRECTS = 5;

/** Fetch `url`; with `allowedHosts`, follow redirects by hand and refuse any hop off the list before fetching it. */
async function fetchWithinHosts(url: string, opts: BrowserToolOptions): Promise<FetchResult> {
  const fetcher = opts.fetchPage ?? fetchPage;
  if (opts.allowedHosts === undefined) return fetcher({ url, timeout: 30_000 });
  assertHostAllowed(url, opts.allowedHosts);
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const result = await fetcher({ url: current, timeout: 30_000, followRedirects: false });
    const location = result.headers['location'];
    if (result.status >= 300 && result.status < 400 && location) {
      const next = new URL(location, current).toString();
      assertHostAllowed(next, opts.allowedHosts, 'a redirect');
      current = next;
      continue;
    }
    // A transport that followed redirects itself still has to land on an allowed host.
    assertHostAllowed(result.url || current, opts.allowedHosts, 'a redirect');
    return result;
  }
  throw new UiSafetyRefusal('host_not_allowed', `refused: more than ${MAX_REDIRECTS} redirects from ${url}`);
}

function readTool(
  name: string,
  description: string,
  parameters: Record<string, unknown>,
  run: (url: string, input: ToolInput) => Promise<{ data: Record<string, unknown>; url: string }>,
): UiToolSpec {
  return {
    schema: { name, description, parameters, riskLevel: 'read-only' },
    describe: (_ctx, input) => {
      const url = String(input.arguments['url']);
      return { action: 'fetch', target: url, url, summary: `Read ${url}` };
    },
    async execute(_ctx, input): Promise<ToolOutput> {
      const { data, url } = await run(String(input.arguments['url']), input);
      return untrustedOutput(data, { source: 'page', url });
    },
  };
}

export function createBrowserTools(options: BrowserToolOptions = {}): UiTool[] {
  const get = (url: string) => fetchWithinHosts(url, options);
  const specs = [
    readTool('browser_fetch', 'Fetch a web page and return its raw HTML', URL_PARAMS, async (url) => {
      const result = await get(url);
      return { data: { status: result.status, html: result.html.slice(0, 50_000), latencyMs: result.latencyMs }, url: result.url || url };
    }),
    readTool('browser_extract', 'Fetch a page and extract structured content (title, text, links, images, metadata)', URL_PARAMS, async (url) => {
      const page = await get(url);
      return { data: { ...extractContent(page.html) }, url: page.url || url };
    }),
    readTool('browser_read', 'Fetch a page and extract the main article text (readability mode)', URL_PARAMS, async (url) => {
      const page = await get(url);
      return { data: { ...readability(page.html) }, url: page.url || url };
    }),
    readTool(
      'browser_scrape',
      'Scrape structured data from a page using CSS selectors',
      {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to scrape' },
          selectors: { type: 'object', description: 'Map of field name to CSS selector', additionalProperties: { type: 'string' } },
        },
        required: ['url', 'selectors'],
      },
      async (url, input) => {
        const selectors = (input.arguments['selectors'] ?? {}) as Record<string, string>;
        const result = await scrape(url, { selectors }, get);
        return { data: { ...result }, url: result.url || url };
      },
    ),
    readTool('browser_sitemap', 'Parse a sitemap XML and return all URLs', URL_PARAMS, async (url) => {
      const entries = await parseSitemap(url, get);
      return { data: { entries }, url };
    }),
  ];
  return specs.map((spec) => defineUiTool(spec));
}
