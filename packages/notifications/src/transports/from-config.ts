// SPDX-License-Identifier: MIT
/**
 * From a channel row to a transport: the row names a provider and its settings, the host resolves the row's
 * connection into a credential and its outbound door, and this returns the email, SMS or push transport ready for
 * `createEmailChannel` / `createSmsChannel` / `createPushChannel`. A new channel, or a change of provider, is a row
 * edit, not a code change.
 */
import type { CredentialMaterial, TokenCache } from '@weaveintel/connect/credentials';
import type { Send } from '@weaveintel/connect';
import type { EmailTransport, SmsTransport } from '../channels-email-sms-teams.js';
import type { PushTransport } from '../channels-push.js';
import { createHttpEmailTransport, type EmailApiProvider } from './email-api.js';
import { TransportError } from './errors.js';
import { isNotificationProvider, NOTIFICATION_PROVIDERS, type NotificationProviderKey } from './providers.js';
import { createHttpSmsTransport, type SmsApiProvider } from './sms-api.js';
import { createSmtpTransport, type SmtpConnect } from './smtp.js';
import { createWebPushTransport, type PushHttp, type PushSubscription, type VapidCredential } from './web-push.js';

/** The part of a channel row this needs. */
export interface TransportConfig {
  readonly provider: string;
  readonly settings?: Readonly<Record<string, string>>;
}

/** What the host supplies for the row's connection. */
export interface TransportDeps {
  /** The connection's credential, opened. For `web_push`, the VAPID pair. */
  readonly credential: CredentialMaterial | VapidCredential;
  /** The host's outbound door (HTTP providers; token sign-in for SMTP). */
  readonly send?: Send;
  /** Opens mail-server connections (SMTP). */
  readonly smtpConnect?: SmtpConnect;
  /** Posts binary bodies (web push). Default: the hardened fetch. */
  readonly pushHttp?: PushHttp;
  readonly cache?: TokenCache;
  readonly cacheKey?: string;
  readonly onRotate?: (parts: Readonly<Record<string, string>>) => Promise<void>;
  readonly onGone?: (subscription: PushSubscription) => void | Promise<void>;
  readonly allowedPushHosts?: readonly string[];
}

/** A transport, tagged with the channel it serves. */
export type ConfiguredTransport =
  | { readonly channel: 'email'; readonly provider: NotificationProviderKey; readonly transport: EmailTransport }
  | { readonly channel: 'sms'; readonly provider: NotificationProviderKey; readonly transport: SmsTransport }
  | { readonly channel: 'push'; readonly provider: NotificationProviderKey; readonly transport: PushTransport };

/** Build the transport a channel row describes. Throws a `TransportError` (safe to show) when the row cannot work. */
export function transportFromConfig(config: TransportConfig, deps: TransportDeps): ConfiguredTransport {
  if (!isNotificationProvider(config.provider)) throw new TransportError('settings', `${config.provider} is not a delivery provider this platform knows.`);
  const provider = config.provider;
  const def = NOTIFICATION_PROVIDERS[provider];
  const settings = config.settings ?? {};
  const shared = {
    ...(deps.cache ? { cache: deps.cache } : {}),
    ...(deps.cacheKey ? { cacheKey: deps.cacheKey } : {}),
    ...(deps.onRotate ? { onRotate: deps.onRotate } : {}),
  };
  if (def.transport === 'web_push') {
    return {
      channel: 'push', provider,
      transport: createWebPushTransport({
        credential: deps.credential as VapidCredential, settings,
        ...(deps.pushHttp ? { http: deps.pushHttp } : {}),
        ...(deps.onGone ? { onGone: deps.onGone } : {}),
        ...(deps.allowedPushHosts ? { allowedHosts: deps.allowedPushHosts } : {}),
      }),
    };
  }
  const credential = deps.credential as CredentialMaterial;
  if (def.transport === 'smtp') {
    if (!deps.smtpConnect) throw new TransportError('settings', 'Sending through a mail server needs the platform’s mail-server connector.');
    return { channel: 'email', provider, transport: createSmtpTransport({ connect: deps.smtpConnect, credential, settings, ...(deps.send ? { send: deps.send } : {}), ...shared }) };
  }
  if (!deps.send) throw new TransportError('settings', `${def.label} needs the platform’s outbound door.`);
  if (def.channel === 'email') {
    return { channel: 'email', provider, transport: createHttpEmailTransport({ provider: provider as EmailApiProvider, settings, send: deps.send, credential, ...shared }) };
  }
  return { channel: 'sms', provider, transport: createHttpSmsTransport({ provider: provider as SmsApiProvider, settings, send: deps.send, credential, ...shared }) };
}
