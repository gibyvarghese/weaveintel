// SPDX-License-Identifier: MIT
/**
 * One call to a provider's HTTPS API: put the connection's credential on the request with `@weaveintel/connect`
 * and send it through the host's own outbound door (`send`). The library makes no network call of its own, holds no
 * secret beyond the call, and never puts a secret or a vendor's error text into an error message.
 */
import { createHash } from 'node:crypto';
import { applyCredential, createTokenCache, type CredentialMaterial, type TokenCache } from '@weaveintel/connect/credentials';
import type { Send, WireRequest } from '@weaveintel/connect';
import { TransportError } from './errors.js';

export { TransportError };

/** What every HTTP transport needs: the door, the connection's credential, and (for token kinds) a cache. */
export interface HttpTransportDeps {
  /** The host's outbound door (its egress policy, logging and timeouts apply). */
  readonly send: Send;
  /** The connection's credential, opened for this transport. */
  readonly credential: CredentialMaterial;
  /** Access-token cache, for credential kinds that fetch tokens. Default: one per transport. */
  readonly cache?: TokenCache;
  /** Token cache key: unique per workspace and credential. Default: derived from the credential. */
  readonly cacheKey?: string;
  /** Called with rotated secret parts (a new refresh token) before the token is used: store them. */
  readonly onRotate?: (parts: Readonly<Record<string, string>>) => Promise<void>;
  readonly now?: () => Date;
}

/** A cache key from the credential's identity (never the secret itself in clear). */
function defaultCacheKey(provider: string, m: CredentialMaterial): string {
  const id = createHash('sha256').update(JSON.stringify([m.kind, m.settings, m.secrets])).digest('hex').slice(0, 32);
  return `notifications:${provider}:${id}`;
}

/** Whether `url` is an https address without credentials in it. */
export function isHttpsUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** Build a caller for one provider. */
export function createProviderCaller(provider: string, deps: HttpTransportDeps) {
  const cache = deps.cache ?? createTokenCache();
  const cacheKey = deps.cacheKey ?? defaultCacheKey(provider, deps.credential);
  return async function call(request: WireRequest, material: CredentialMaterial = deps.credential): Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string }> {
    if (!isHttpsUrl(request.url)) throw new TransportError('settings', `The ${provider} address must be a secure (https) address.`);
    const applied = await applyCredential(request, material, {
      send: deps.send,
      cache,
      cacheKey,
      ...(deps.now ? { now: deps.now } : {}),
      ...(deps.onRotate ? { onRotate: deps.onRotate } : {}),
    });
    if (!applied.ok) throw new TransportError('credential', applied.sentence);
    const r = await deps.send(applied.request);
    if (!r.ok) throw new TransportError(r.kind === 'refused' ? 'refused' : 'unreachable', `${provider} could not be reached: ${r.sentence}`);
    if (r.status === 401 || r.status === 403) {
      if (cacheKey) cache.drop(cacheKey);
      throw new TransportError('credential', `${provider} did not accept the connection’s credential (HTTP ${r.status}).`, r.status);
    }
    if (r.status < 200 || r.status > 299) throw new TransportError('rejected', `${provider} refused the message (HTTP ${r.status}).`, r.status);
    return { status: r.status, headers: r.headers, body: r.body };
  };
}

/** Parse a JSON answer, or undefined. */
export function jsonOf(body: string): Record<string, unknown> | undefined {
  try {
    const v = JSON.parse(body) as unknown;
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Trim a trailing slash from a base address. */
export function base(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47 /* '/' */) end--;
  return url.slice(0, end);
}

/** A form body (application/x-www-form-urlencoded). */
export function formBody(fields: ReadonlyArray<readonly [string, string]>): string {
  const p = new URLSearchParams();
  for (const [k, v] of fields) p.append(k, v);
  return p.toString();
}
