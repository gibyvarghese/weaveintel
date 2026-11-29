// SPDX-License-Identifier: MIT
/**
 * The delivery providers the transports can speak, described as data.
 *
 * A host shows this catalogue when someone sets up a notification channel: pick a provider, pick a connection
 * (the same connection picker as everywhere else) whose credential is one of the kinds the provider accepts, and
 * fill the provider's settings. The chosen provider and settings are a row (for example a notification-channel row
 * naming a `connection_key`); `transportFromConfig` turns that row into a working transport. No code per provider.
 *
 * It is a closed list, like the credential kinds in `@weaveintel/connect`: a provider arrives as a release of this
 * file plus its request recipe and tests.
 */
import type { CredentialKindKey } from '@weaveintel/connect/credentials';
import { TransportError } from './errors.js';

/** One setting a provider needs (plain, shown, never secret). */
export interface ProviderSetting {
  readonly name: string;
  readonly label: string;
  readonly default?: string;
  readonly required?: boolean;
  readonly choices?: readonly string[];
}

/** One provider: which channel it delivers, how it is reached, the credential kinds it accepts and its settings. */
export interface NotificationProviderDefinition {
  readonly label: string;
  readonly channel: 'email' | 'sms' | 'push';
  /** `http`: an HTTPS API through the host's outbound door. `smtp`: a mail server. `web_push`: a browser push service. */
  readonly transport: 'http' | 'smtp' | 'web_push';
  /** Credential kinds (from `@weaveintel/connect`) a connection must hold. `vapid` is the push key pair. */
  readonly credentialKinds: readonly (CredentialKindKey | 'vapid')[];
  readonly settings: readonly ProviderSetting[];
  /** Where the vendor documents the API this recipe follows. */
  readonly reference: string;
}

/** The provider catalogue. */
export const NOTIFICATION_PROVIDERS = {
  smtp: {
    label: 'Mail server (SMTP)', channel: 'email', transport: 'smtp', credentialKinds: ['basic', 'bearer_token', 'oauth_client', 'oauth_refresh', 'none'],
    settings: [
      { name: 'host', label: 'Server name', required: true },
      { name: 'port', label: 'Port (587 with starttls, 465 with tls)' },
      { name: 'security', label: 'Encryption', default: 'starttls', choices: ['starttls', 'tls'] },
      { name: 'helo_name', label: 'Name this platform gives the server', default: 'localhost' },
      { name: 'username', label: 'Mailbox to sign in as, for a token sign-in (XOAUTH2)' },
    ],
    reference: 'RFC 5321 (SMTP), RFC 3207 (STARTTLS), RFC 4954 / 4616 (AUTH PLAIN), XOAUTH2',
  },
  sendgrid: {
    label: 'SendGrid', channel: 'email', transport: 'http', credentialKinds: ['bearer_token', 'api_key'],
    settings: [{ name: 'base_url', label: 'API address (EU accounts use https://api.eu.sendgrid.com)', default: 'https://api.sendgrid.com' }],
    reference: 'https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send',
  },
  postmark: {
    label: 'Postmark', channel: 'email', transport: 'http', credentialKinds: ['api_key', 'bearer_token'],
    settings: [
      { name: 'base_url', label: 'API address', default: 'https://api.postmarkapp.com' },
      { name: 'message_stream', label: 'Message stream', default: 'outbound' },
    ],
    reference: 'https://postmarkapp.com/developer/api/email-api',
  },
  mailgun: {
    label: 'Mailgun', channel: 'email', transport: 'http', credentialKinds: ['basic'],
    settings: [
      { name: 'domain', label: 'Sending domain', required: true },
      { name: 'base_url', label: 'API address (EU accounts use https://api.eu.mailgun.net)', default: 'https://api.mailgun.net' },
    ],
    reference: 'https://documentation.mailgun.com/docs/mailgun/api-reference/send/mailgun/messages',
  },
  resend: {
    label: 'Resend', channel: 'email', transport: 'http', credentialKinds: ['bearer_token', 'api_key'],
    settings: [{ name: 'base_url', label: 'API address', default: 'https://api.resend.com' }],
    reference: 'https://resend.com/docs/api-reference/emails/send-email',
  },
  microsoft_graph: {
    label: 'Microsoft 365 (Graph sendMail)', channel: 'email', transport: 'http', credentialKinds: ['oauth_client', 'oauth_refresh', 'jwt_bearer', 'bearer_token'],
    settings: [
      { name: 'sender', label: 'Mailbox that sends (user id or address)', required: true },
      { name: 'base_url', label: 'API address', default: 'https://graph.microsoft.com' },
    ],
    reference: 'https://learn.microsoft.com/graph/api/user-sendmail',
  },
  twilio: {
    label: 'Twilio SMS', channel: 'sms', transport: 'http', credentialKinds: ['basic'],
    settings: [
      { name: 'account_sid', label: 'Account SID (defaults to the credential’s user name)' },
      { name: 'from', label: 'Sending number (E.164)' },
      { name: 'messaging_service_sid', label: 'Messaging service SID (instead of a sending number)' },
      { name: 'base_url', label: 'API address', default: 'https://api.twilio.com' },
    ],
    reference: 'https://www.twilio.com/docs/messaging/api/message-resource#create-a-message-resource',
  },
  vonage: {
    label: 'Vonage SMS (Messages API)', channel: 'sms', transport: 'http', credentialKinds: ['basic', 'bearer_token'],
    settings: [
      { name: 'from', label: 'Sending number or name', required: true },
      { name: 'base_url', label: 'API address', default: 'https://api.nexmo.com' },
    ],
    reference: 'https://developer.vonage.com/en/api/messages',
  },
  sinch: {
    label: 'Sinch SMS', channel: 'sms', transport: 'http', credentialKinds: ['bearer_token', 'oauth_client'],
    settings: [
      { name: 'service_plan_id', label: 'Service plan id', required: true },
      { name: 'from', label: 'Sending number', required: true },
      { name: 'region', label: 'Region', default: 'us', choices: ['us', 'eu', 'au', 'br', 'ca'] },
    ],
    reference: 'https://developers.sinch.com/docs/sms/api-reference/sms/tag/Batches/#tag/Batches/operation/SendSMS',
  },
  web_push: {
    label: 'Browser push (Web Push with VAPID)', channel: 'push', transport: 'web_push', credentialKinds: ['vapid'],
    settings: [
      { name: 'subject', label: 'Contact for the push services (mailto: or https: address)', required: true },
      { name: 'ttl', label: 'Seconds a push service keeps an undelivered message', default: '86400' },
      { name: 'urgency', label: 'Urgency', default: 'normal', choices: ['very-low', 'low', 'normal', 'high'] },
    ],
    reference: 'RFC 8030 (Web Push), RFC 8291 (message encryption), RFC 8292 (VAPID)',
  },
} as const satisfies Record<string, NotificationProviderDefinition>;

/** A provider in the catalogue. */
export type NotificationProviderKey = keyof typeof NOTIFICATION_PROVIDERS;

/** Whether a value names a provider in the catalogue. */
export function isNotificationProvider(v: unknown): v is NotificationProviderKey {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(NOTIFICATION_PROVIDERS, v);
}

/** A provider setting's value: what is set, else its default, else empty. */
export function providerSetting(provider: NotificationProviderKey, settings: Readonly<Record<string, string>> | undefined, name: string): string {
  const set = settings?.[name];
  if (set !== undefined && set !== '') return set;
  const def = (NOTIFICATION_PROVIDERS[provider].settings as readonly ProviderSetting[]).find((s) => s.name === name);
  return def?.default ?? '';
}

/** The required settings a provider is missing (empty when it has them all). */
export function missingProviderSettings(provider: NotificationProviderKey, settings: Readonly<Record<string, string>> | undefined): string[] {
  return (NOTIFICATION_PROVIDERS[provider].settings as readonly ProviderSetting[])
    .filter((s) => s.required === true && providerSetting(provider, settings, s.name) === '')
    .map((s) => s.name);
}

/**
 * Refuse (with a `TransportError`) a connection whose credential kind the provider does not accept, or settings that
 * miss a required one. Transports call it when they are built, so a misconfigured channel fails at set-up.
 */
export function checkProviderConnection(provider: NotificationProviderKey, credentialKind: string, settings: Readonly<Record<string, string>> | undefined): void {
  const def = NOTIFICATION_PROVIDERS[provider];
  const kinds = def.credentialKinds as readonly string[];
  if (!kinds.includes(credentialKind)) {
    throw new TransportError('credential', `${def.label} needs a connection with ${kinds.join(' or ')} credentials, not ${credentialKind}.`);
  }
  const missing = missingProviderSettings(provider, settings);
  if (missing.length > 0) throw new TransportError('settings', `${def.label} needs ${missing.join(', ')}.`);
}
