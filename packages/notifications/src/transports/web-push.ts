// SPDX-License-Identifier: MIT
/**
 * Browser push (Web Push) with VAPID: the transport encrypts each message for the browser that subscribed and
 * signs the request with the connection's VAPID key pair.
 *
 * --- For someone new to this ---
 * When a person allows notifications, their browser hands the page a *subscription*: an address at their browser's
 * push service (Google, Mozilla, Apple, Microsoft) and two keys. To send them something, the platform encrypts the
 * message with those keys (RFC 8291, so the push service cannot read it) and posts it to the address, signed with
 * the platform's own VAPID key (RFC 8292, so the push service knows who is sending). The VAPID key pair is the
 * credential: the private key is the secret part, the public key and contact are settings, and both are kept on a
 * connection like any other credential. `generateVapidKeys` makes a new pair.
 *
 * Subscription addresses come from browsers, so they are checked: https only, and only on the known push services
 * (`DEFAULT_PUSH_SERVICE_HOSTS`, which a host may change). When a push service says a subscription is gone (404 or
 * 410), `onGone` is called so the host can delete it.
 */
// no-raw-fetch: allow (reason: the only `fetch` here is the hardened closure from createHardenedFetch)
import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from 'node:crypto';
import { createHardenedFetch, type ChannelTarget } from '@weaveintel/core';
import type { PushContent, PushTransport } from '../channels-push.js';
import { TransportError } from './errors.js';
import { providerSetting } from './providers.js';

/** The VAPID key pair as a connection holds it: the private key is secret, the public key a setting. */
export interface VapidCredential {
  readonly kind?: string;
  readonly secrets: Readonly<Record<string, string>>;
  readonly settings: Readonly<Record<string, string>>;
}

/** One browser's push subscription. */
export interface PushSubscription {
  readonly endpoint: string;
  /** The browser's public key (base64url, 65 bytes uncompressed). */
  readonly p256dh: string;
  /** The browser's auth secret (base64url, 16 bytes). */
  readonly auth: string;
}

/** A POST with a binary body, through the host's door. */
export type PushHttp = (url: string, init: { readonly headers: Readonly<Record<string, string>>; readonly body: Uint8Array }) => Promise<{ readonly status: number; readonly headers: Readonly<Record<string, string>> }>;

export interface WebPushTransportOptions {
  /** `private_key` (secret) and `public_key` (setting), base64url. */
  readonly credential: VapidCredential;
  /** `subject` (mailto: or https:), `ttl`, `urgency`. */
  readonly settings: Readonly<Record<string, string>>;
  /** How requests leave. Default: the hardened (SSRF-guarded) fetch. */
  readonly http?: PushHttp;
  /** Push service hosts a subscription may point at. */
  readonly allowedHosts?: readonly string[];
  /** Called when a push service says the subscription no longer exists. */
  readonly onGone?: (subscription: PushSubscription) => void | Promise<void>;
  readonly now?: () => Date;
}

/** Hosts the browsers' push services use. */
export const DEFAULT_PUSH_SERVICE_HOSTS: readonly string[] = [
  'fcm.googleapis.com',
  'android.googleapis.com',
  'updates.push.services.mozilla.com',
  'push.services.mozilla.com',
  'push.apple.com',
  'notify.windows.com',
];

const b64u = (buf: Uint8Array): string => Buffer.from(buf).toString('base64url');
const fromB64u = (s: string): Buffer => Buffer.from(s, 'base64url');

/** A new VAPID key pair, base64url: store `privateKey` as the secret part and `publicKey` as a setting. */
export function generateVapidKeys(): { readonly publicKey: string; readonly privateKey: string } {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) };
}

/** Read a subscription from a channel target: the address is the subscription JSON, or the endpoint with keys in metadata. */
export function subscriptionOf(target: ChannelTarget): PushSubscription {
  const meta = target.metadata ?? {};
  let endpoint = target.address;
  let keys: Record<string, unknown> = (meta['keys'] as Record<string, unknown> | undefined) ?? meta;
  if (target.address.trim().startsWith('{')) {
    try {
      const j = JSON.parse(target.address) as { endpoint?: unknown; keys?: Record<string, unknown> };
      endpoint = typeof j.endpoint === 'string' ? j.endpoint : '';
      keys = j.keys ?? {};
    } catch {
      throw new TransportError('settings', 'The push subscription is not valid JSON.');
    }
  }
  const p256dh = typeof keys['p256dh'] === 'string' ? keys['p256dh'] : '';
  const auth = typeof keys['auth'] === 'string' ? keys['auth'] : '';
  if (!endpoint || !p256dh || !auth) throw new TransportError('settings', 'The push subscription needs an endpoint and its p256dh and auth keys.');
  return { endpoint, p256dh, auth };
}

/** Whether a subscription endpoint is https on an allowed push service. */
export function isAllowedPushEndpoint(endpoint: string, allowedHosts: readonly string[] = DEFAULT_PUSH_SERVICE_HOSTS): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:' || u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  return allowedHosts.some((h) => host === h || host.endsWith(`.${h}`));
}

function vapidKey(credential: VapidCredential): { privateKey: ReturnType<typeof createPrivateKey>; publicKey: string } {
  const d = credential.secrets['private_key'] ?? '';
  const pub = credential.settings['public_key'] ?? '';
  if (!d) throw new TransportError('credential', 'The VAPID private key has not been stored yet.');
  const raw = fromB64u(pub);
  if (raw.length !== 65 || raw[0] !== 4) throw new TransportError('credential', 'The VAPID public key must be a P-256 public key (65 bytes, base64url).');
  try {
    const privateKey = createPrivateKey({ key: { kty: 'EC', crv: 'P-256', d, x: b64u(raw.subarray(1, 33)), y: b64u(raw.subarray(33)) }, format: 'jwk' });
    return { privateKey, publicKey: pub };
  } catch {
    throw new TransportError('credential', 'The VAPID key pair could not be read.');
  }
}

/** The VAPID Authorization header for one push service (RFC 8292). */
export function vapidAuthorization(credential: VapidCredential, endpoint: string, subject: string, now: Date, ttlSeconds = 12 * 3600): string {
  const { privateKey, publicKey } = vapidKey(credential);
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: Math.floor(now.getTime() / 1000) + Math.min(ttlSeconds, 24 * 3600), sub: subject })));
  const sig = sign('sha256', Buffer.from(`${header}.${claims}`), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${publicKey}`;
}

/** The largest payload one push can carry once encrypted (4096-byte record). */
export const MAX_PUSH_PAYLOAD_BYTES = 4096 - 16 - 1 - 86;

/**
 * Encrypt a payload for one subscription (RFC 8291, `aes128gcm`). `ephemeral` and `salt` exist for tests; leave them
 * out in use.
 */
export function encryptPushPayload(sub: Pick<PushSubscription, 'p256dh' | 'auth'>, payload: Uint8Array, testing: { readonly ephemeralPrivateKey?: Uint8Array; readonly salt?: Uint8Array } = {}): Buffer {
  const uaPublic = fromB64u(sub.p256dh);
  const authSecret = fromB64u(sub.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new TransportError('settings', 'The subscription’s p256dh key is not a P-256 public key.');
  if (authSecret.length < 16) throw new TransportError('settings', 'The subscription’s auth secret is too short.');
  if (payload.length > MAX_PUSH_PAYLOAD_BYTES) throw new TransportError('rejected', `A push message can carry at most ${MAX_PUSH_PAYLOAD_BYTES} bytes.`);
  const ecdh = createECDH('prime256v1');
  if (testing.ephemeralPrivateKey) ecdh.setPrivateKey(Buffer.from(testing.ephemeralPrivateKey));
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  let secret: Buffer;
  try {
    secret = ecdh.computeSecret(uaPublic);
  } catch {
    throw new TransportError('settings', 'The subscription’s p256dh key is not a valid point.');
  }
  const salt = testing.salt ? Buffer.from(testing.salt) : randomBytes(16);
  const keyInfo = Buffer.concat([Buffer.from('WebPush: info\0', 'latin1'), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync('sha256', secret, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0', 'latin1'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0', 'latin1'), 12));
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([Buffer.from(payload), Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096, 0);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

function defaultHttp(): PushHttp {
  const { fetch } = createHardenedFetch({ errorTag: 'notifications:web-push', timeoutMs: 10_000 });
  return async (url, init) => {
    const resp = await fetch(url, { method: 'POST', headers: { ...init.headers }, body: new Uint8Array(init.body) as unknown as BodyInit });
    const headers: Record<string, string> = {};
    resp.headers.forEach((v, k) => {
      headers[k.toLowerCase()] = v;
    });
    return { status: resp.status, headers };
  };
}

/** A VAPID contact: `mailto:` with an address, or an `https:` address, with no spaces. Linear, no regex. */
function isContactAddress(subject: string): boolean {
  if (subject.length === 0 || subject.length > 2048 || /\s/.test(subject)) return false;
  if (subject.startsWith('mailto:')) {
    const at = subject.indexOf('@', 'mailto:'.length);
    return at > 'mailto:'.length && at < subject.length - 1;
  }
  return subject.startsWith('https://') && subject.length > 'https://'.length;
}

/**
 * A push transport for browser push with VAPID. Use it with `createPushChannel({ transport, render })`; the channel's
 * `render` still decides what the push carries.
 */
export function createWebPushTransport(opts: WebPushTransportOptions): PushTransport {
  const subject = providerSetting('web_push', opts.settings, 'subject');
  if (!isContactAddress(subject)) throw new TransportError('settings', 'Browser push needs a contact: a mailto: or https: address.');
  vapidKey(opts.credential); // refuse a bad key pair at set-up
  const ttl = Math.max(0, Math.min(2_419_200, Number(providerSetting('web_push', opts.settings, 'ttl')) || 0));
  const urgency = providerSetting('web_push', opts.settings, 'urgency');
  if (!['very-low', 'low', 'normal', 'high'].includes(urgency)) throw new TransportError('settings', 'Urgency must be very-low, low, normal or high.');
  const http = opts.http ?? defaultHttp();
  const allowed = opts.allowedHosts ?? DEFAULT_PUSH_SERVICE_HOSTS;
  const now = opts.now ?? (() => new Date());
  return {
    async send(_ctx, target, content: PushContent) {
      const sub = subscriptionOf(target);
      if (!isAllowedPushEndpoint(sub.endpoint, allowed)) throw new TransportError('refused', 'The push subscription does not point at a known push service.');
      const payload = Buffer.from(JSON.stringify({ title: content.title, ...(content.body ? { body: content.body } : {}), ...(content.data ? { data: content.data } : {}) }), 'utf8');
      const body = encryptPushPayload(sub, payload);
      const r = await http(sub.endpoint, {
        headers: {
          authorization: vapidAuthorization(opts.credential, sub.endpoint, subject, now()),
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: String(ttl),
          urgency,
        },
        body,
      });
      if (r.status === 404 || r.status === 410) {
        try {
          await opts.onGone?.(sub);
        } catch {
          /* the host's clean-up is never load-bearing */
        }
        throw new TransportError('gone', 'The browser’s push subscription no longer exists.', r.status);
      }
      if (r.status === 401 || r.status === 403) throw new TransportError('credential', `The push service did not accept the VAPID signature (HTTP ${r.status}).`, r.status);
      if (r.status < 200 || r.status > 299) throw new TransportError('rejected', `The push service refused the message (HTTP ${r.status}).`, r.status);
      return { providerId: r.headers['location'] ?? '' };
    },
  };
}
