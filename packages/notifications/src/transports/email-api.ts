// SPDX-License-Identifier: MIT
/**
 * Email through a provider's HTTPS API (SendGrid, Postmark, Mailgun, Resend, Microsoft Graph), with the connection's
 * credential. Each provider is a request recipe: where to post, how to write the message, where the key goes and
 * where the provider's message id comes back.
 */
import type { CredentialMaterial } from '@weaveintel/connect/credentials';
import type { WireRequest } from '@weaveintel/connect';
import type { EmailEnvelope, EmailTransport } from '../channels-email-sms-teams.js';
import { base, createProviderCaller, formBody, jsonOf, type HttpTransportDeps } from './http.js';
import { checkProviderConnection, providerSetting } from './providers.js';

/** The email providers reached over HTTPS. */
export type EmailApiProvider = 'sendgrid' | 'postmark' | 'mailgun' | 'resend' | 'microsoft_graph';

export interface HttpEmailTransportOptions extends HttpTransportDeps {
  readonly provider: EmailApiProvider;
  /** The provider's settings (see `NOTIFICATION_PROVIDERS`). */
  readonly settings?: Readonly<Record<string, string>>;
}

/** Split `"Name <a@b.c>"` into its parts. */
export function parseAddress(raw: string): { email: string; name?: string } {
  const s = raw.trim();
  const open = s.lastIndexOf('<');
  if (open >= 0 && s.endsWith('>')) {
    const email = s.slice(open + 1, -1).trim();
    let name = s.slice(0, open).trim();
    if (name.startsWith('"')) name = name.slice(1);
    if (name.endsWith('"')) name = name.slice(0, -1);
    name = name.trim();
    if (email && !email.includes('>') && !name.includes('"') && !name.includes('<')) return { email, ...(name ? { name } : {}) };
  }
  return { email: s };
}

/** For a key or token credential, the provider decides which header the key goes in. */
export function keyAt(material: CredentialMaterial, header: string, prefix: string): CredentialMaterial {
  if (material.kind === 'api_key') return { ...material, settings: { ...material.settings, placement: 'header', name: header, prefix } };
  if (material.kind === 'bearer_token' && header !== 'authorization') {
    return { kind: 'api_key', secrets: { api_key: material.secrets['token'] ?? '' }, settings: { placement: 'header', name: header, prefix } };
  }
  return material;
}

/** Build the provider request for one email. */
export function buildEmailRequest(provider: EmailApiProvider, settings: Readonly<Record<string, string>> | undefined, e: EmailEnvelope): WireRequest {
  const s = (name: string) => providerSetting(provider, settings, name);
  const from = parseAddress(e.from);
  const headers = e.headers ?? {};
  const json = { 'content-type': 'application/json', accept: 'application/json' };
  switch (provider) {
    case 'sendgrid':
      return {
        method: 'POST', url: `${base(s('base_url'))}/v3/mail/send`, headers: json,
        body: JSON.stringify({
          personalizations: [{ to: [{ email: e.to }] }],
          from: { email: from.email, ...(from.name ? { name: from.name } : {}) },
          subject: e.subject,
          content: [{ type: 'text/plain', value: e.text }, ...(e.html ? [{ type: 'text/html', value: e.html }] : [])],
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        }),
      };
    case 'postmark':
      return {
        method: 'POST', url: `${base(s('base_url'))}/email`, headers: json,
        body: JSON.stringify({
          From: e.from, To: e.to, Subject: e.subject, TextBody: e.text, ...(e.html ? { HtmlBody: e.html } : {}),
          MessageStream: s('message_stream'),
          ...(Object.keys(headers).length > 0 ? { Headers: Object.entries(headers).map(([Name, Value]) => ({ Name, Value })) } : {}),
        }),
      };
    case 'mailgun':
      return {
        method: 'POST', url: `${base(s('base_url'))}/v3/${encodeURIComponent(s('domain'))}/messages`,
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: formBody([
          ['from', e.from], ['to', e.to], ['subject', e.subject], ['text', e.text],
          ...(e.html ? ([['html', e.html]] as const) : []),
          ...Object.entries(headers).map(([k, v]) => [`h:${k}`, v] as const),
        ]),
      };
    case 'resend':
      return {
        method: 'POST', url: `${base(s('base_url'))}/emails`, headers: json,
        body: JSON.stringify({ from: e.from, to: [e.to], subject: e.subject, text: e.text, ...(e.html ? { html: e.html } : {}), ...(Object.keys(headers).length > 0 ? { headers } : {}) }),
      };
    case 'microsoft_graph': {
      // Graph only carries custom headers that start with x- (internetMessageHeaders).
      const custom = Object.entries(headers).filter(([k]) => /^x-/i.test(k)).map(([name, value]) => ({ name, value }));
      return {
        method: 'POST', url: `${base(s('base_url'))}/v1.0/users/${encodeURIComponent(s('sender'))}/sendMail`, headers: json,
        body: JSON.stringify({
          message: {
            subject: e.subject,
            body: e.html ? { contentType: 'HTML', content: e.html } : { contentType: 'Text', content: e.text },
            toRecipients: [{ emailAddress: { address: e.to } }],
            ...(custom.length > 0 ? { internetMessageHeaders: custom } : {}),
          },
          saveToSentItems: false,
        }),
      };
    }
  }
}

/** The provider's message id from its answer. */
function messageId(provider: EmailApiProvider, r: { headers: Readonly<Record<string, string>>; body: string }): string {
  const h = (n: string) => r.headers[n] ?? r.headers[n.toLowerCase()] ?? '';
  const j = jsonOf(r.body);
  switch (provider) {
    case 'sendgrid':
      return h('x-message-id');
    case 'postmark':
      return typeof j?.['MessageID'] === 'string' ? j['MessageID'] : '';
    case 'mailgun':
    case 'resend':
      return typeof j?.['id'] === 'string' ? j['id'] : '';
    case 'microsoft_graph':
      return h('request-id');
  }
}

/**
 * An email transport over a provider's HTTPS API. Use it with `createEmailChannel({ transport, from })`.
 * Fails (rejects with a `TransportError`) before sending when the credential kind or a required setting is wrong.
 */
export function createHttpEmailTransport(opts: HttpEmailTransportOptions): EmailTransport {
  checkProviderConnection(opts.provider, opts.credential.kind, opts.settings);
  const call = createProviderCaller(opts.provider, opts);
  const material =
    opts.provider === 'postmark' ? keyAt(opts.credential, 'x-postmark-server-token', '') :
    opts.provider === 'sendgrid' || opts.provider === 'resend' ? keyAt(opts.credential, 'authorization', 'Bearer ') :
    opts.credential;
  return {
    async send(_ctx, envelope) {
      const r = await call(buildEmailRequest(opts.provider, opts.settings, envelope), material);
      return { providerId: messageId(opts.provider, r) };
    },
  };
}
