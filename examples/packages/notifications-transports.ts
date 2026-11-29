/**
 * Example: real email, SMS and browser-push delivery that takes a connection's credential
 *
 * `@weaveintel/notifications/transports` turns a notification-channel row (a provider and its settings) plus the
 * connection it names (a `@weaveintel/connect` credential) into a working transport for the email, SMS and push
 * channels. Every request leaves through the host's own outbound door (`send`), so egress rules and logging stay
 * the host's; the library holds no secret beyond the call and never shows one in an error.
 *
 * This example shows:
 * - the provider catalogue as data (which credential kinds and settings each provider needs);
 * - email through SendGrid and SMS through Twilio, built from rows with `transportFromConfig`;
 * - email through a mail server (SMTP): STARTTLS before signing in, AUTH PLAIN, a MIME message;
 * - browser push with VAPID: a key pair made with `generateVapidKeys`, the payload encrypted for the browser.
 *
 * Reach for it when a deployment needs notifications to actually leave the platform, configured by rows rather than
 * code. In memory, no keys, no network: the door, the mail server and the push service are small fakes here.
 *
 * Run: npx tsx examples/packages/notifications-transports.ts
 */
import assert from 'node:assert/strict';
import { createECDH, randomBytes } from 'node:crypto';
import { weaveContext, type NotificationMessage } from '@weaveintel/core';
import type { SendResult, WireRequest } from '@weaveintel/connect';
import { createEmailChannel, createPushChannel, createSmsChannel } from '@weaveintel/notifications';
import {
  NOTIFICATION_PROVIDERS,
  createSmtpTransport,
  generateVapidKeys,
  transportFromConfig,
  type SmtpConnect,
} from '@weaveintel/notifications/transports';

const ctx = weaveContext({ tenantId: 'acme' });
const message = { id: 'n1', title: 'Assigned to you', body: 'INC0042 is yours', deepLink: 'https://app.example.com/inc/42' } as NotificationMessage;

// ─── 1. The catalogue a set-up screen shows ───────────────────────────────────────────────────────────────────
assert.deepEqual(NOTIFICATION_PROVIDERS.twilio.credentialKinds, ['basic']);
assert.ok(NOTIFICATION_PROVIDERS.smtp.settings.some((s) => s.name === 'host'));

// ─── 2. The host's outbound door (here: records requests and answers like the providers do) ───────────────────
const sent: WireRequest[] = [];
const send = async (r: WireRequest): Promise<SendResult> => {
  sent.push(r);
  if (r.url.includes('sendgrid')) return { ok: true, status: 202, headers: { 'x-message-id': 'sg-1' }, body: '' };
  return { ok: true, status: 201, headers: {}, body: JSON.stringify({ sid: 'SM1' }) };
};

// ─── 3. Email and SMS from channel rows; each row names a provider and its connection ─────────────────────────
const emailRow = { provider: 'sendgrid', settings: {} };
const smsRow = { provider: 'twilio', settings: { from: '+15005550006' } };
const email = transportFromConfig(emailRow, { send, credential: { kind: 'bearer_token', secrets: { token: 'SG.key' }, settings: {} } });
const sms = transportFromConfig(smsRow, { send, credential: { kind: 'basic', secrets: { password: 'tw-token' }, settings: { username: 'AC123' } } });
assert.ok(email.channel === 'email' && sms.channel === 'sms');

const emailChannel = createEmailChannel({ transport: email.transport, from: 'Service desk <desk@example.com>' });
assert.equal((await emailChannel.send(ctx, message, { kind: 'email', address: 'ann@example.com' })).status, 'sent');
assert.equal(sent[0]!.headers['authorization'], 'Bearer SG.key');

const smsChannel = createSmsChannel({ transport: sms.transport });
assert.equal((await smsChannel.send(ctx, message, { kind: 'sms', address: '+64211234567' })).messageId, 'SM1');
assert.equal(sent[1]!.url, 'https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');

// ─── 4. A mail server (SMTP) — the host opens the socket; the library speaks SMTP ──────────────────────────────
const conversation: string[] = [];
const connect: SmtpConnect = async () => {
  const replies = ['220 mail.example.com'];
  let inData = false;
  return {
    async write(text) {
      if (inData) {
        if (text.endsWith('\r\n.\r\n')) { inData = false; replies.push('250 queued'); }
        return;
      }
      const line = text.trimEnd();
      conversation.push(line.split(' ').slice(0, 2).join(' '));
      if (line.startsWith('EHLO')) replies.push('250-mail.example.com', '250-STARTTLS', '250 AUTH PLAIN');
      else if (line === 'STARTTLS') replies.push('220 ready');
      else if (line.startsWith('AUTH')) replies.push('235 ok');
      else if (line === 'DATA') { inData = true; replies.push('354 go'); }
      else if (line === 'QUIT') replies.push('221 bye');
      else replies.push('250 ok');
    },
    async readLine() { return replies.shift() ?? '421 closed'; },
    async startTls() { conversation.push('(now encrypted)'); },
    async close() {},
  };
};
const smtp = createSmtpTransport({ connect, credential: { kind: 'basic', secrets: { password: 'pw' }, settings: { username: 'desk@example.com' } }, settings: { host: 'smtp.example.com' } });
await createEmailChannel({ transport: smtp, from: 'desk@example.com' }).send(ctx, message, { kind: 'email', address: 'ann@example.com' });
assert.deepEqual(conversation.slice(0, 5), ['EHLO localhost', 'STARTTLS', '(now encrypted)', 'EHLO localhost', 'AUTH PLAIN']);

// ─── 5. Browser push with VAPID ───────────────────────────────────────────────────────────────────────────────
const vapid = generateVapidKeys(); // store privateKey as the connection's secret, publicKey as its setting
const browser = createECDH('prime256v1');
browser.generateKeys();
const subscription = JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: browser.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') } });
let pushed: { url: string; headers: Readonly<Record<string, string>>; bytes: number } | undefined;
const push = transportFromConfig(
  { provider: 'web_push', settings: { subject: 'mailto:ops@example.com' } },
  { credential: { secrets: { private_key: vapid.privateKey }, settings: { public_key: vapid.publicKey } }, pushHttp: async (url, init) => { pushed = { url, headers: init.headers, bytes: init.body.length }; return { status: 201, headers: {} }; } },
);
assert.ok(push.channel === 'push');
// The channel's render decides what the lock screen shows: the type, never the record title.
const pushChannel = createPushChannel({ transport: push.transport, render: () => ({ title: 'New assignment' }) });
assert.equal((await pushChannel.send(ctx, message, { kind: 'push', address: subscription })).status, 'sent');
assert.equal(pushed!.headers['content-encoding'], 'aes128gcm');
assert.ok(pushed!.headers['authorization']!.startsWith('vapid t='));

console.log('notifications-transports example: all assertions passed');
