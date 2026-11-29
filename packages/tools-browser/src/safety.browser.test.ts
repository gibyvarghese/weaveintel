// SPDX-License-Identifier: MIT
/**
 * The allowed-hosts guard and password masking in a real browser, against a local server. Skipped when no
 * Playwright browser is installed.
 */
import { describe, it, expect } from 'vitest';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright-core';
import { weaveContext } from '@weaveintel/core';
import { BrowserPool, createAutomationTools } from './index.js';

const haveBrowser = (() => { try { return existsSync(chromium.executablePath()); } catch { return false; } })();
const ctx = weaveContext({});

describe.skipIf(!haveBrowser)('browser tools in a real browser', () => {
  it('blocks a click off the allowed hosts, refuses a redirect off them, and never shows a password', async () => {
    let port = 0;
    const hostsSeen: string[] = [];
    const server = createServer((req, res) => {
      hostsSeen.push(String(req.headers.host));
      if (req.url === '/redirect') return void res.writeHead(302, { location: `http://localhost:${port}/` }).end();
      res.writeHead(200, { 'content-type': 'text/html' }).end(
        `<!doctype html><html><body><a id="away" href="http://localhost:${port}/">Away</a>` +
        `<label for="pw">Password</label><input id="pw" type="password"></body></html>`,
      );
    }).listen(0, '127.0.0.1');
    await new Promise((r) => server.once('listening', r));
    port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    const pool = new BrowserPool({ headless: true });
    const tools = createAutomationTools({ pool, allowedHosts: ['127.0.0.1'], resolveCredential: async () => 'S3cret!' });
    const t = (name: string) => tools.find((x) => x.schema.name === name)!;
    const call = (name: string, args: Record<string, unknown>) => t(name).invoke(ctx, { name, arguments: args });
    try {
      const opened = await call('browser_open', { url: `${base}/` });
      const { sessionId } = JSON.parse(opened.content) as { sessionId: string };
      expect(sessionId).toBeTruthy();

      // A link to another host: the main-frame navigation is aborted before it is sent, so the other host is never
      // asked for anything; the error page left behind is not on the list either, so the step is refused.
      const away = await call('browser_click', { sessionId, selector: '#away' });
      expect(away.metadata).toMatchObject({ refused: 'host_not_allowed' });
      expect(hostsSeen.some((h) => h.startsWith('localhost'))).toBe(false);

      // A redirect to another host: refused before the browser follows it.
      await call('browser_navigate', { sessionId, url: `${base}/` });
      const redirected = await call('browser_navigate', { sessionId, url: `${base}/redirect` });
      expect(redirected.isError).toBe(true);
      expect(hostsSeen.some((h) => h.startsWith('localhost'))).toBe(false);
      expect(pool.require(sessionId).page.url()).not.toContain('localhost');

      await call('browser_navigate', { sessionId, url: `${base}/` });
      const refused = await call('browser_fill', { sessionId, selector: '#pw', value: 'hunter2' });
      expect(refused.metadata).toMatchObject({ refused: 'password_from_model' });
      const filled = await call('browser_fill', { sessionId, selector: '#pw', credentialRef: 'cred-1' });
      expect(await pool.require(sessionId).page.locator('#pw').inputValue()).toBe('S3cret!');
      expect(filled.content).not.toContain('S3cret!');
      expect(filled.content).toContain('********');
    } finally {
      await pool.dispose();
      server.close();
    }
  }, 30000);
});
