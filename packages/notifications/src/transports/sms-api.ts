// SPDX-License-Identifier: MIT
/**
 * SMS through a provider's HTTPS API (Twilio, Vonage Messages, Sinch), with the connection's credential.
 */
import type { WireRequest } from '@weaveintel/connect';
import type { SmsEnvelope, SmsTransport } from '../channels-email-sms-teams.js';
import { TransportError } from './errors.js';
import { base, createProviderCaller, formBody, jsonOf, type HttpTransportDeps } from './http.js';
import { checkProviderConnection, providerSetting } from './providers.js';

/** The SMS providers reached over HTTPS. */
export type SmsApiProvider = 'twilio' | 'vonage' | 'sinch';

export interface HttpSmsTransportOptions extends HttpTransportDeps {
  readonly provider: SmsApiProvider;
  readonly settings?: Readonly<Record<string, string>>;
}

/** Build the provider request for one text message. `username` is the basic credential's user name, if any. */
export function buildSmsRequest(provider: SmsApiProvider, settings: Readonly<Record<string, string>> | undefined, e: SmsEnvelope, username = ''): WireRequest {
  const s = (name: string) => providerSetting(provider, settings, name);
  switch (provider) {
    case 'twilio': {
      const account = s('account_sid') || username;
      const service = s('messaging_service_sid');
      return {
        method: 'POST',
        url: `${base(s('base_url'))}/2010-04-01/Accounts/${encodeURIComponent(account)}/Messages.json`,
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: formBody([['To', e.to], service ? ['MessagingServiceSid', service] : ['From', s('from')], ['Body', e.text]]),
      };
    }
    case 'vonage':
      return {
        method: 'POST', url: `${base(s('base_url'))}/v1/messages`, headers: { 'content-type': 'application/json', accept: 'application/json' },
        // The Messages API takes numbers without the leading +.
        body: JSON.stringify({ message_type: 'text', channel: 'sms', to: e.to.replace(/^\+/, ''), from: s('from').replace(/^\+/, ''), text: e.text }),
      };
    case 'sinch':
      return {
        method: 'POST',
        url: `https://${encodeURIComponent(s('region'))}.sms.api.sinch.com/xms/v1/${encodeURIComponent(s('service_plan_id'))}/batches`,
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ from: s('from'), to: [e.to], body: e.text }),
      };
  }
}

function messageId(provider: SmsApiProvider, body: string): string {
  const j = jsonOf(body);
  const v = provider === 'twilio' ? j?.['sid'] : provider === 'vonage' ? j?.['message_uuid'] : j?.['id'];
  return typeof v === 'string' ? v : '';
}

/** An SMS transport over a provider's HTTPS API. Use it with `createSmsChannel({ transport })`. */
export function createHttpSmsTransport(opts: HttpSmsTransportOptions): SmsTransport {
  checkProviderConnection(opts.provider, opts.credential.kind, opts.settings);
  if (opts.provider === 'twilio') {
    const s = (n: string) => providerSetting('twilio', opts.settings, n);
    if (!s('from') && !s('messaging_service_sid')) throw new TransportError('settings', 'Twilio SMS needs a sending number or a messaging service SID.');
  }
  const call = createProviderCaller(opts.provider, opts);
  const username = opts.credential.settings['username'] ?? '';
  return {
    async send(_ctx, envelope) {
      const r = await call(buildSmsRequest(opts.provider, opts.settings, envelope, username));
      return { providerId: messageId(opts.provider, r.body) };
    },
  };
}
