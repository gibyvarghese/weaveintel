// SPDX-License-Identifier: MIT
/**
 * Browsing as the person: every session is owned by {tenant, person}, and a person's sign-in state (Playwright
 * storage state: cookies and local storage) is kept sealed per tenant + person + host, so the browser works an
 * application with the person's own login and everything it lets them do.
 *
 * - `SessionOwner`, `ownerFromContext`, `assertSessionOwner`: a session id from another owner is refused.
 * - `BrowserStateStore`: the sealed storage port (get / put / delete, with expiry). `createSealedBrowserStateStore`
 *   keeps it on a `RuntimeKvStore` and seals with the host's `seal` / `unseal` (an envelope from
 *   `@weaveintel/encryption`, a KMS); it never stores plain text and returns nothing once expired.
 * - `restoreBrowserState` / `saveBrowserState`: what `browser_open` restores and what a sign-in saves.
 *
 * Cookie values never reach the model: tools return only that state was saved, for which host, until when.
 */
import { weaveInMemoryPersistence, type ExecutionContext, type RuntimeKvStore, type WeaveRuntime } from '@weaveintel/core';
import type { BrowserContext } from 'playwright-core';

/** Who a browser session belongs to. */
export interface SessionOwner {
  readonly tenantId: string;
  readonly personId: string;
}

/** Playwright storage state: cookies and per-origin local storage. */
export type BrowserStorageState = Awaited<ReturnType<BrowserContext['storageState']>>;

/** The owner a call acts for: the context's tenant and user, when both are set. */
export function ownerFromContext(ctx: ExecutionContext): SessionOwner | undefined {
  return ctx.tenantId && ctx.userId ? { tenantId: ctx.tenantId, personId: ctx.userId } : undefined;
}

/** Whether two owners are the same (two missing owners are the same: an unowned session for an unowned caller). */
export function sameOwner(a: SessionOwner | undefined, b: SessionOwner | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.tenantId === b.tenantId && a.personId === b.personId;
}

/** Thrown when a call names a session that belongs to someone else. */
export class BrowserSessionOwnerError extends Error {
  public override readonly name = 'BrowserSessionOwnerError';
  constructor(sessionId: string) {
    super(`refused: browser session "${sessionId}" belongs to another person`);
  }
}

/** Throws `BrowserSessionOwnerError` unless `session` belongs to `owner`. */
export function assertSessionOwner(session: { readonly id: string; readonly owner?: SessionOwner }, owner: SessionOwner | undefined): void {
  if (!sameOwner(session.owner, owner)) throw new BrowserSessionOwnerError(session.id);
}

// ─── The sealed storage port ────────────────────────────────────────────────────────────────────────────────

/** Whose state, for which host. */
export interface BrowserStateKey {
  readonly tenantId: string;
  readonly personId: string;
  readonly host: string;
}

export interface SavedBrowserState {
  readonly state: BrowserStorageState;
  readonly savedAt: string;
  readonly expiresAt: string;
}

/** Where sign-in state is kept. Implementations seal it at rest and never return it after `expiresAt`. */
export interface BrowserStateStore {
  get(key: BrowserStateKey): Promise<SavedBrowserState | undefined>;
  put(key: BrowserStateKey, state: BrowserStorageState, options: { readonly expiresAt: Date | string }): Promise<void>;
  delete(key: BrowserStateKey): Promise<boolean>;
}

export interface SealedBrowserStateStoreOptions {
  /** Seals the serialised state (encrypts and authenticates it). Required: plain text is never stored. */
  seal: (plain: string) => string | Promise<string>;
  unseal: (sealed: string) => string | Promise<string>;
  /** The key-value store. Default: `runtime.persistence.kv`, else in memory. */
  kv?: RuntimeKvStore;
  runtime?: WeaveRuntime;
  namespace?: string;
  /** For tests: the clock. */
  now?: () => number;
}

const keyPart = (s: string) => encodeURIComponent(s);

/** A `BrowserStateStore` on a key-value store, sealed with the host's seal. */
export function createSealedBrowserStateStore(opts: SealedBrowserStateStoreOptions): BrowserStateStore {
  if (typeof opts.seal !== 'function' || typeof opts.unseal !== 'function') {
    throw new Error('createSealedBrowserStateStore: seal and unseal are required; browser state is never stored in plain text');
  }
  const kv = opts.kv ?? opts.runtime?.persistence?.kv ?? weaveInMemoryPersistence().kv;
  const ns = opts.namespace ?? 'browser-state';
  const now = opts.now ?? Date.now;
  const k = (key: BrowserStateKey) => `${ns}:${keyPart(key.tenantId)}:${keyPart(key.personId)}:${keyPart(key.host.toLowerCase())}`;

  return {
    async get(key) {
      const sealed = await kv.get(k(key));
      if (!sealed) return undefined;
      let saved: SavedBrowserState;
      try {
        saved = JSON.parse(await opts.unseal(sealed)) as SavedBrowserState;
      } catch {
        return undefined;
      }
      if (!(Date.parse(saved.expiresAt) > now())) {
        await kv.delete(k(key));
        return undefined;
      }
      return saved;
    },
    async put(key, state, { expiresAt }) {
      const at = typeof expiresAt === 'string' ? Date.parse(expiresAt) : expiresAt.getTime();
      const saved: SavedBrowserState = { state, savedAt: new Date(now()).toISOString(), expiresAt: new Date(at).toISOString() };
      const ttlMs = at - now();
      if (ttlMs <= 0) return;
      await kv.set(k(key), await opts.seal(JSON.stringify(saved)), { ttlMs });
    },
    async delete(key) {
      return kv.delete(k(key));
    },
  };
}

// ─── Restore and save ───────────────────────────────────────────────────────────────────────────────────────

/** Options shared by the automation and auth tools for browsing as the person. */
export interface PersonBrowsingOptions {
  /** Where sign-in state is restored from and saved to. Without it nothing is restored or saved. */
  readonly stateStore?: BrowserStateStore;
  /** How long saved state lasts. Default: 8 hours. */
  readonly stateTtlMs?: number;
  /**
   * Identity-provider hosts whose saved state (the person's IdP session) is restored when an application host has
   * none, so an application that signs in through that IdP lets the person straight in.
   */
  readonly identityProviderHosts?: readonly string[];
  /** The owner a call acts for. Default: `ownerFromContext(ctx)`. */
  readonly sessionOwner?: (ctx: ExecutionContext) => SessionOwner | undefined;
}

function hostOf(url: string): string | undefined {
  try { return new URL(url).hostname.toLowerCase() || undefined; } catch { return undefined; }
}

/** The person's saved state for `url`'s host, else their identity-provider sessions merged, else undefined. */
export async function restoreBrowserState(
  options: PersonBrowsingOptions,
  owner: SessionOwner | undefined,
  url: string,
): Promise<BrowserStorageState | undefined> {
  const host = hostOf(url);
  if (!options.stateStore || !owner || !host) return undefined;
  const own = await options.stateStore.get({ ...owner, host });
  if (own) return own.state;
  const idp: BrowserStorageState = { cookies: [], origins: [] };
  for (const h of options.identityProviderHosts ?? []) {
    const saved = await options.stateStore.get({ ...owner, host: h });
    if (saved) {
      idp.cookies.push(...saved.state.cookies);
      idp.origins.push(...saved.state.origins);
    }
  }
  return idp.cookies.length || idp.origins.length ? idp : undefined;
}

/** Save the session's state for the host it is on; returns what to tell the model (never the state). */
export async function saveBrowserState(
  options: PersonBrowsingOptions,
  owner: SessionOwner | undefined,
  session: { readonly page: { url(): string }; readonly context: Pick<BrowserContext, 'storageState'> },
): Promise<{ saved: true; host: string; expiresAt: string }> {
  if (!options.stateStore) throw new Error('No browser state store is configured; sign-in state is not saved');
  if (!owner) throw new Error('No person to save sign-in state for (the call has no tenant and user)');
  const host = hostOf(session.page.url());
  if (!host) throw new Error('The page has no host to save sign-in state for');
  const expiresAt = new Date(Date.now() + (options.stateTtlMs ?? 8 * 60 * 60 * 1000));
  await options.stateStore.put({ ...owner, host }, await session.context.storageState(), { expiresAt });
  return { saved: true, host, expiresAt: expiresAt.toISOString() };
}
