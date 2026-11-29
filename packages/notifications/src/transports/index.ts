// SPDX-License-Identifier: MIT
/**
 * @weaveintel/notifications/transports — real email, SMS and browser-push transports that take a connection's
 * credential (`@weaveintel/connect`) and leave through the host's own outbound door.
 *
 * - Email: SMTP (STARTTLS or TLS; PLAIN, LOGIN or XOAUTH2 sign-in), SendGrid, Postmark, Mailgun, Resend, Microsoft Graph.
 * - SMS: Twilio, Vonage Messages, Sinch.
 * - Push: Web Push with VAPID (RFC 8030 / 8291 / 8292), payloads encrypted per browser.
 * - `NOTIFICATION_PROVIDERS`: the providers as data (credential kinds, settings) for a host's set-up screens, and
 *   `transportFromConfig` to build a transport from a channel row.
 */
export { NOTIFICATION_PROVIDERS, isNotificationProvider, providerSetting, missingProviderSettings, checkProviderConnection, type NotificationProviderDefinition, type NotificationProviderKey, type ProviderSetting } from './providers.js';
export { TransportError } from './errors.js';
export { isHttpsUrl, type HttpTransportDeps } from './http.js';
export { createHttpEmailTransport, buildEmailRequest, parseAddress, type EmailApiProvider, type HttpEmailTransportOptions } from './email-api.js';
export { createHttpSmsTransport, buildSmsRequest, type SmsApiProvider, type HttpSmsTransportOptions } from './sms-api.js';
export { createSmtpTransport, buildMimeMessage, dotStuff, encodeHeaderWord, type SmtpConnect, type SmtpSocket, type SmtpTransportOptions } from './smtp.js';
export {
  createWebPushTransport,
  generateVapidKeys,
  encryptPushPayload,
  vapidAuthorization,
  subscriptionOf,
  isAllowedPushEndpoint,
  DEFAULT_PUSH_SERVICE_HOSTS,
  MAX_PUSH_PAYLOAD_BYTES,
  type PushSubscription,
  type PushHttp,
  type VapidCredential,
  type WebPushTransportOptions,
} from './web-push.js';
export { transportFromConfig, type TransportConfig, type TransportDeps, type ConfiguredTransport } from './from-config.js';
