// SPDX-License-Identifier: MIT
/**
 * Browsing as the person: sessions owned by {tenant, person}, sign-in state kept sealed per tenant+person+host,
 * and sign-in done by the person in a handoff. A stand-in browser (no Playwright, no network).
 */
import { describe, it, expect, vi } from 'vitest';
import { weaveContext, weaveInMemoryPersistence, type ExecutionContext, type ToolOutput } from '@weaveintel/core';
import {
  createAutomationTools,
  createBrowserAuthTools,
  createDurableBrowserHandoffStore,
  createSealedBrowserStateStore,
  markHandoffCompleted,
  type AutomationSessionPool,
  type BrowserSession,
  type BrowserStorageState,
  type OpenOptions,
} from './index.js';

const asPerson = (tenantId: string, userId: string): ExecutionContext => weaveContext({ tenantId, userId });
const alice = asPerson('t1', 'alice');
const bob = asPerson('t1', 'bob');
const aliceElsewhere = asPerson('t2', 'alice');

const COOKIE_VALUE = 'sekrit-session-cookie-value';
const state = (value = COOKIE_VALUE): BrowserStorageState => ({
  cookies: [{ name: 'sid', value, domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' }],
  origins: [],
});

/** A seal that is reversible but never stores the plain text (tests check the stored text). */
const seal = (plain: string) => `sealed:${Buffer.from(plain).toString('base64').split('').reverse().join('')}`;
const unseal = (sealed: string) => Buffer.from(sealed.slice('sealed:'.length).split('').reverse().join(''), 'base64').toString();

/** A stand-in pool. Its `require` ignores owners on purpose: the tools must refuse on their own. */
function fakePool() {
  const sessions = new Map<string, BrowserSession>();
  const opened: OpenOptions[] = [];
  let n = 0;
  const pool: AutomationSessionPool = {
    async open(url, opts = {}) {
      opened.push(opts);
      const id = `s${++n}`;
      const page = { current: url };
      const session = {
        id,
        owner: opts.owner,
        handoffState: 'none',
        page: { url: () => page.current, goto: async (u: string) => { page.current = u; } },
        context: { storageState: async () => state(), cookies: async () => state().cookies },
        settle: async () => {},
        touch: () => {},
        snapshot: async () => ({ text: `[Page] ${page.current}`, elements: [] }),
        screenshot: async () => 'iVBORw0KGgo=',
        locator: () => ({ click: async () => {} }),
      } as unknown as BrowserSession;
      sessions.set(id, session);
      return { session, snapshot: await session.snapshot() };
    },
    require(id) {
      const s = sessions.get(id);
      if (!s) throw new Error(`Browser session "${id}" not found.`);
      return s;
    },
    close: async (id) => { sessions.delete(id); },
  };
  return { pool, opened, sessions };
}

const call = (tools: ReturnType<typeof createAutomationTools>, name: string, ctx: ExecutionContext, args: Record<string, unknown>): Promise<ToolOutput> =>
  tools.find((t) => t.schema.name === name)!.invoke(ctx, { name, arguments: args });
const callAuth = (tools: ReturnType<typeof createBrowserAuthTools>, name: string, ctx: ExecutionContext, args: Record<string, unknown>): Promise<ToolOutput> =>
  tools.find((t) => t.schema.name === name)!.invoke(ctx, { name, arguments: args });
const sessionIdOf = (out: ToolOutput) => (JSON.parse(out.content) as { sessionId: string }).sessionId;

describe('session owners', () => {
  it('the person who opened a session can use it', async () => {
    const { pool } = fakePool();
    const tools = createAutomationTools({ pool });
    const id = sessionIdOf(await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' }));
    const snap = await call(tools, 'browser_snapshot', alice, { sessionId: id });
    expect(snap.isError).toBeFalsy();
  });
  it('refuses a session id from another person, and from the same person in another tenant', async () => {
    const { pool } = fakePool();
    const tools = createAutomationTools({ pool });
    const auth = createBrowserAuthTools({ pool });
    const id = sessionIdOf(await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' }));
    for (const ctx of [bob, aliceElsewhere, weaveContext({})]) {
      const out = await call(tools, 'browser_snapshot', ctx, { sessionId: id });
      expect(out.isError).toBe(true);
      expect(out.metadata).toMatchObject({ refused: 'not_session_owner' });
      expect(out.content).not.toContain('[Page]');
      const viaAuth = await callAuth(auth, 'browser_detect_auth', ctx, { sessionId: id });
      expect(viaAuth.metadata).toMatchObject({ refused: 'not_session_owner' });
    }
  });
  it('opens the session owned by the caller', async () => {
    const { pool, opened } = fakePool();
    await call(createAutomationTools({ pool }), 'browser_open', alice, { url: 'https://app.example.com/' });
    expect(opened[0]!.owner).toEqual({ tenantId: 't1', personId: 'alice' });
  });
});

describe('the sealed state store', () => {
  it('keeps state per tenant, person and host, sealed at rest', async () => {
    const kv = weaveInMemoryPersistence().kv;
    const store = createSealedBrowserStateStore({ kv, seal, unseal });
    await store.put({ tenantId: 't1', personId: 'alice', host: 'app.example.com' }, state(), { expiresAt: new Date(Date.now() + 60_000) });
    expect((await store.get({ tenantId: 't1', personId: 'alice', host: 'app.example.com' }))?.state.cookies[0]!.value).toBe(COOKIE_VALUE);
    expect(await store.get({ tenantId: 't1', personId: 'bob', host: 'app.example.com' })).toBeUndefined();
    expect(await store.get({ tenantId: 't2', personId: 'alice', host: 'app.example.com' })).toBeUndefined();
    expect(await store.get({ tenantId: 't1', personId: 'alice', host: 'other.example.com' })).toBeUndefined();
    const raw = await kv.list('');
    expect(raw).toHaveLength(1);
    expect(raw[0]!.value).not.toContain(COOKIE_VALUE);
  });
  it('a key part cannot spill into another (no tenant:person collisions)', async () => {
    const store = createSealedBrowserStateStore({ kv: weaveInMemoryPersistence().kv, seal, unseal });
    await store.put({ tenantId: 'a:b', personId: 'c', host: 'h.example' }, state(), { expiresAt: new Date(Date.now() + 60_000) });
    expect(await store.get({ tenantId: 'a', personId: 'b:c', host: 'h.example' })).toBeUndefined();
  });
  it('does not return expired state, and deletes it', async () => {
    let now = 1_000_000;
    const kv = weaveInMemoryPersistence().kv;
    const store = createSealedBrowserStateStore({ kv, seal, unseal, now: () => now });
    const key = { tenantId: 't1', personId: 'alice', host: 'app.example.com' };
    await store.put(key, state(), { expiresAt: new Date(now + 1000) });
    expect(await store.get(key)).toBeDefined();
    now += 1001;
    expect(await store.get(key)).toBeUndefined();
    expect(await kv.list('')).toHaveLength(0);
  });
  it('refuses to be built without a seal', () => {
    expect(() => createSealedBrowserStateStore({ seal: undefined as never, unseal })).toThrow(/seal/);
  });
});

describe('restoring and saving sign-in', () => {
  function setup(now = () => Date.now()) {
    const { pool, opened } = fakePool();
    const stateStore = createSealedBrowserStateStore({ kv: weaveInMemoryPersistence().kv, seal, unseal, now });
    return { pool, opened, stateStore, tools: createAutomationTools({ pool, stateStore }), auth: createBrowserAuthTools({ pool, stateStore }) };
  }

  it('browser_save_cookies saves sealed state and never returns cookie values', async () => {
    const { tools, auth, stateStore } = setup();
    const id = sessionIdOf(await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' }));
    const out = await callAuth(auth, 'browser_save_cookies', alice, { sessionId: id });
    expect(out.isError).toBeFalsy();
    expect(out.content).not.toContain(COOKIE_VALUE);
    expect(JSON.parse(out.content)).toMatchObject({ saved: true, host: 'app.example.com' });
    expect((await stateStore.get({ tenantId: 't1', personId: 'alice', host: 'app.example.com' }))?.state.cookies[0]!.value).toBe(COOKIE_VALUE);
  });
  it('browser_save_cookies with no store refuses and still returns no cookies', async () => {
    const { pool } = fakePool();
    const tools = createAutomationTools({ pool });
    const id = sessionIdOf(await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' }));
    const out = await callAuth(createBrowserAuthTools({ pool }), 'browser_save_cookies', alice, { sessionId: id });
    expect(out.isError).toBe(true);
    expect(out.content).not.toContain(COOKIE_VALUE);
  });
  it('restores the person’s saved state on open, and only theirs', async () => {
    const { tools, stateStore, opened } = setup();
    await stateStore.put({ tenantId: 't1', personId: 'alice', host: 'app.example.com' }, state(), { expiresAt: new Date(Date.now() + 60_000) });
    await call(tools, 'browser_open', alice, { url: 'https://app.example.com/home' });
    await call(tools, 'browser_open', bob, { url: 'https://app.example.com/home' });
    await call(tools, 'browser_open', aliceElsewhere, { url: 'https://app.example.com/home' });
    expect(opened[0]!.storageState?.cookies[0]!.value).toBe(COOKIE_VALUE);
    expect(opened[1]!.storageState).toBeUndefined();
    expect(opened[2]!.storageState).toBeUndefined();
  });
  it('does not restore expired state', async () => {
    let now = 5_000_000;
    const { tools, stateStore, opened } = setup(() => now);
    await stateStore.put({ tenantId: 't1', personId: 'alice', host: 'app.example.com' }, state(), { expiresAt: new Date(now + 10) });
    now += 11;
    await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' });
    expect(opened[0]!.storageState).toBeUndefined();
  });
  it('reuses the person’s identity-provider session for an app that signs in through it', async () => {
    const { pool, opened } = fakePool();
    const stateStore = createSealedBrowserStateStore({ kv: weaveInMemoryPersistence().kv, seal, unseal });
    await stateStore.put({ tenantId: 't1', personId: 'alice', host: 'idp.example.net' }, state('idp-cookie'), { expiresAt: new Date(Date.now() + 60_000) });
    const tools = createAutomationTools({ pool, stateStore, identityProviderHosts: ['idp.example.net'] });
    await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' });
    await call(tools, 'browser_open', bob, { url: 'https://app.example.com/' });
    expect(opened[0]!.storageState?.cookies.map((c) => c.value)).toEqual(['idp-cookie']);
    expect(opened[1]!.storageState).toBeUndefined();
  });
});

describe('the person signs in through a handoff', () => {
  it('records a durable sign-in handoff for the owner, waits until the person is done, then saves their state', async () => {
    const { pool } = fakePool();
    const runtimeKv = weaveInMemoryPersistence();
    const handoffStore = createDurableBrowserHandoffStore({ runtime: { persistence: runtimeKv } as never });
    const stateStore = createSealedBrowserStateStore({ kv: weaveInMemoryPersistence().kv, seal, unseal });
    const liveView = vi.fn(async () => 'https://live.example.org/view/abc');
    const tools = createAutomationTools({ pool, stateStore });
    const auth = createBrowserAuthTools({ pool, stateStore, handoffStore, liveView });

    const id = sessionIdOf(await call(tools, 'browser_open', alice, { url: 'https://app.example.com/login' }));
    const req = await callAuth(auth, 'browser_handoff_request', alice, { sessionId: id, reason: 'Sign in with MFA', kind: 'sign_in' });
    const { taskId } = JSON.parse(req.content) as { taskId: string };
    expect(req.content).not.toContain('iVBORw0KGgo='); // the screenshot is for the person, not the model

    const stored = await handoffStore.get(taskId);
    expect(stored).toMatchObject({ kind: 'sign_in', status: 'pending', tenantId: 't1', personId: 'alice', liveViewUrl: 'https://live.example.org/view/abc', pageUrl: 'https://app.example.com/login' });

    // Another person cannot resume it.
    const stolen = await callAuth(auth, 'browser_handoff_resume', bob, { sessionId: id, taskId });
    expect(stolen.metadata).toMatchObject({ refused: 'not_session_owner' });

    // The model cannot resume before the person is done.
    const early = JSON.parse((await callAuth(auth, 'browser_handoff_resume', alice, { sessionId: id, taskId })).content) as { status: string };
    expect(early.status).toBe('waiting');

    await markHandoffCompleted(handoffStore, taskId);
    const resumed = await callAuth(auth, 'browser_handoff_resume', alice, { sessionId: id, taskId });
    expect(JSON.parse(resumed.content)).toMatchObject({ status: 'resumed', signInSaved: true });
    expect(resumed.content).not.toContain(COOKIE_VALUE);
    expect(await handoffStore.get(taskId)).toBeUndefined();
    expect(await stateStore.get({ tenantId: 't1', personId: 'alice', host: 'app.example.com' })).toBeDefined();
  });
  it('a resume with a handoff of another session is refused', async () => {
    const { pool } = fakePool();
    const handoffStore = createDurableBrowserHandoffStore();
    const tools = createAutomationTools({ pool });
    const auth = createBrowserAuthTools({ pool, handoffStore });
    const a = sessionIdOf(await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' }));
    const b = sessionIdOf(await call(tools, 'browser_open', alice, { url: 'https://app.example.com/' }));
    const { taskId } = JSON.parse((await callAuth(auth, 'browser_handoff_request', alice, { sessionId: a, reason: 'x' })).content) as { taskId: string };
    await markHandoffCompleted(handoffStore, taskId);
    const out = await callAuth(auth, 'browser_handoff_resume', alice, { sessionId: b, taskId });
    expect(out.isError).toBe(true);
  });
});
