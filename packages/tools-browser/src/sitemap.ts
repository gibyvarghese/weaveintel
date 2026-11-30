/**
 * Sitemap parser — fetches and parses XML sitemaps
 */
import type { SitemapEntry } from './types.js';
import { fetchPage } from './fetcher.js';

/**
 * Fetch and parse a sitemap, following nested sitemap indexes. `fetchHtml` replaces the page fetch (the browser tools
 * pass one that keeps to the allowed hosts, redirects included); nested sitemaps go through it too.
 */
export async function parseSitemap(
  url: string,
  fetchHtml: (url: string) => Promise<{ html: string }> = (u) => fetchPage({ url: u, timeout: 30_000 }),
): Promise<SitemapEntry[]> {
  const result = await fetchHtml(url);
  const entries: SitemapEntry[] = [];

  // Parse <url> entries
  const urlRe = /<url>([\s\S]*?)<\/url>/gi;
  let m: RegExpExecArray | null;
  while ((m = urlRe.exec(result.html)) !== null) {
    const block = m[1]!;
    const loc = block.match(/<loc>([\s\S]*?)<\/loc>/i)?.[1]?.trim();
    if (!loc) continue;
    entries.push({
      loc,
      lastmod: block.match(/<lastmod>([\s\S]*?)<\/lastmod>/i)?.[1]?.trim(),
      changefreq: block.match(/<changefreq>([\s\S]*?)<\/changefreq>/i)?.[1]?.trim(),
      priority: block.match(/<priority>([\s\S]*?)<\/priority>/i)?.[1] ? Number(block.match(/<priority>([\s\S]*?)<\/priority>/i)![1]) : undefined,
    });
  }

  // Also check for sitemap index
  const sitemapRe = /<sitemap>([\s\S]*?)<\/sitemap>/gi;
  while ((m = sitemapRe.exec(result.html)) !== null) {
    const loc = m[1]!.match(/<loc>([\s\S]*?)<\/loc>/i)?.[1]?.trim();
    if (loc) {
      const nested = await parseSitemap(loc, fetchHtml);
      entries.push(...nested);
    }
  }

  return entries;
}
