// SPDX-License-Identifier: MIT
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { weaveContext, type NotificationMessage } from '@weaveintel/core';
import { isCredentialKind, type CredentialMaterial } from '@weaveintel/connect/credentials';
import type { SendResult, WireRequest } from '@weaveintel/connect';
import { createEmailChannel, createSmsChannel } from '../channels-email-sms-teams.js';
import { createPushChannel } from '../channels-push.js';
import {
  NOTIFICATION_PROVIDERS,
  TransportError,
  createHttpEmailTransport,
  createHttpSmsTransport,
  createSmtpTransport,
  createWebPushTransport,
  dotStuff,
  encodeHeaderWord,
  encryptPushPayload,
  generateVapidKeys,
  parseAddress,
  transportFromConfig,
  type SmtpConnect,
  type SmtpSocket,
} from './index.js';
import { base } from './http.js';

const ctx = weaveContext({ tenantId: 't1' });
const msg: NotificationMessage = { id: 'm1', title: 'Assigned to you', body: 'INC0042 is yours', deepLink: 'https://app.example.com/inc/42' } as NotificationMessage;

/** A fake outbound door that records requests and answers from a script. */
function door(answer: (r: WireRequest) => Partial<Extract<SendResult, { ok: true }>> | SendResult) {
  const sent: WireRequest[] = [];
  const send = async (r: WireRequest): Promise<SendResult> => {
    sent.push(r);
    const a = answer(r);
    if ('ok' in a && a.ok === false) return a;
    return { ok: true, status: 202, headers: {}, body: '', ...(a as object) } as SendResult;
  };
  return { send, sent };
}

const bearer = (token: string): CredentialMaterial => ({ kind: 'bearer_token', secrets: { token }, settings: {} });
const apiKey = (key: string): CredentialMaterial => ({ kind: 'api_key', secrets: { api_key: key }, settings: {} });
const basic = (username: string, password: string): CredentialMaterial => ({ kind: 'basic', secrets: { password }, settings: { username } });

describe('provider catalogue', () => {
  it('names only credential kinds the connect catalogue has (plus the VAPID pair)', () => {
    for (const [key, def] of Object.entries(NOTIFICATION_PROVIDERS)) {
      for (const kind of def.credentialKinds) expect(kind === 'vapid' || isCredentialKind(kind), `${key}: ${kind}`).toBe(true);
    }
  });
});

describe('email over provider APIs', () => {
  it('SendGrid: bearer key on the request, message id from the answer, through the email channel', async () => {
    const d = door(() => ({ status: 202, headers: { 'x-message-id': 'sg-1' } }));
    const channel = createEmailChannel({ transport: createHttpEmailTransport({ provider: 'sendgrid', send: d.send, credential: bearer('SG.secret') }), from: 'Desk <desk@example.com>', headers: { 'List-Unsubscribe': '<https://x/u>' } });
    const r = await channel.send(ctx, msg, { kind: 'email', address: 'ann@example.com' });
    expect(r).toMatchObject({ status: 'sent', messageId: 'sg-1' });
    const req = d.sent[0]!;
    expect(req.url).toBe('https://api.sendgrid.com/v3/mail/send');
    expect(req.headers['authorization']).toBe('Bearer SG.secret');
    expect(JSON.parse(req.body!)).toMatchObject({ personalizations: [{ to: [{ email: 'ann@example.com' }] }], from: { email: 'desk@example.com', name: 'Desk' }, subject: 'Assigned to you', headers: { 'List-Unsubscribe': '<https://x/u>' } });
    // An api_key credential goes in the same header.
    const d2 = door(() => ({}));
    await createHttpEmailTransport({ provider: 'sendgrid', send: d2.send, credential: apiKey('SG.k2') }).send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' });
    expect(d2.sent[0]!.headers['authorization']).toBe('Bearer SG.k2');
  });

  it('Postmark puts the key in its own header, even from a token credential', async () => {
    for (const cred of [apiKey('pm-key'), bearer('pm-key')]) {
      const d = door(() => ({ status: 200, body: JSON.stringify({ MessageID: 'pm-1' }) }));
      const out = await createHttpEmailTransport({ provider: 'postmark', send: d.send, credential: cred }).send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't', html: '<p>t</p>' });
      expect(out.providerId).toBe('pm-1');
      expect(d.sent[0]!.headers['x-postmark-server-token']).toBe('pm-key');
      expect(d.sent[0]!.headers['authorization']).toBeUndefined();
      expect(JSON.parse(d.sent[0]!.body!)).toMatchObject({ From: 'x@y.co', To: 'a@b.co', HtmlBody: '<p>t</p>', MessageStream: 'outbound' });
    }
  });

  it('Mailgun: basic sign-in, form body, domain and EU address from settings', async () => {
    const d = door(() => ({ status: 200, body: JSON.stringify({ id: '<mg-1@mg>' }) }));
    const t = createHttpEmailTransport({ provider: 'mailgun', send: d.send, credential: basic('api', 'mg-key'), settings: { domain: 'mg.example.com', base_url: 'https://api.eu.mailgun.net' } });
    expect((await t.send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't', headers: { 'X-Tag': 'inc' } })).providerId).toBe('<mg-1@mg>');
    const req = d.sent[0]!;
    expect(req.url).toBe('https://api.eu.mailgun.net/v3/mg.example.com/messages');
    expect(req.headers['authorization']).toBe(`Basic ${Buffer.from('api:mg-key').toString('base64')}`);
    expect(new URLSearchParams(req.body!).get('h:X-Tag')).toBe('inc');
    expect(() => createHttpEmailTransport({ provider: 'mailgun', send: d.send, credential: basic('api', 'k') })).toThrow(/needs domain/);
  });

  it('Resend: bearer key and id from the answer', async () => {
    const d = door(() => ({ status: 200, body: JSON.stringify({ id: 're-1' }) }));
    expect((await createHttpEmailTransport({ provider: 'resend', send: d.send, credential: bearer('re_x') }).send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' })).providerId).toBe('re-1');
    expect(JSON.parse(d.sent[0]!.body!)).toMatchObject({ to: ['a@b.co'] });
  });

  it('Microsoft Graph: fetches an app token once through the same door, then sends', async () => {
    const d = door((r) => (r.url.includes('/token') ? { status: 200, body: JSON.stringify({ access_token: 'graph-at', expires_in: 3600 }) } : { status: 202, headers: { 'request-id': 'g-1' } }));
    const cred: CredentialMaterial = { kind: 'oauth_client', secrets: { client_secret: 'cs' }, settings: { client_id: 'cid', token_url: 'https://login.microsoftonline.com/t/oauth2/v2.0/token', scope: 'https://graph.microsoft.com/.default' } };
    const t = createHttpEmailTransport({ provider: 'microsoft_graph', send: d.send, credential: cred, settings: { sender: 'desk@contoso.com' } });
    await t.send(ctx, { to: 'a@b.co', from: 'desk@contoso.com', subject: 's', text: 't', headers: { 'X-Ref': '42', 'List-Id': 'no' } });
    await t.send(ctx, { to: 'c@b.co', from: 'desk@contoso.com', subject: 's2', text: 't2' });
    expect(d.sent.map((r) => r.url)).toEqual([
      'https://login.microsoftonline.com/t/oauth2/v2.0/token',
      'https://graph.microsoft.com/v1.0/users/desk%40contoso.com/sendMail',
      'https://graph.microsoft.com/v1.0/users/desk%40contoso.com/sendMail',
    ]);
    expect(d.sent[1]!.headers['authorization']).toBe('Bearer graph-at');
    expect(JSON.parse(d.sent[1]!.body!).message.internetMessageHeaders).toEqual([{ name: 'X-Ref', value: '42' }]);
  });

  it('refuses a wrong credential kind or an insecure address at set-up, and never shows the secret', async () => {
    expect(() => createHttpEmailTransport({ provider: 'mailgun', send: async () => ({ ok: true, status: 200, headers: {}, body: '' }), credential: bearer('x'), settings: { domain: 'd' } })).toThrow(TransportError);
    const insecure = createHttpEmailTransport({ provider: 'sendgrid', send: async () => ({ ok: true, status: 200, headers: {}, body: '' }), credential: bearer('x'), settings: { base_url: 'http://api.sendgrid.com' } });
    await expect(insecure.send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' })).rejects.toThrow(/secure \(https\)/);

    const d = door(() => ({ status: 401, body: '{"errors":[{"message":"bad key SG.topsecret"}]}' }));
    const channel = createEmailChannel({ transport: createHttpEmailTransport({ provider: 'sendgrid', send: d.send, credential: bearer('SG.topsecret') }), from: 'x@y.co' });
    const r = await channel.send(ctx, msg, { kind: 'email', address: 'ann@example.com' });
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('did not accept');
    expect(r.detail).not.toContain('topsecret');
    const unreachable = door(() => ({ ok: false, kind: 'refused', code: 'EGRESS', sentence: 'That address is not allowed.' }));
    const r2 = await createEmailChannel({ transport: createHttpEmailTransport({ provider: 'sendgrid', send: unreachable.send, credential: bearer('k') }), from: 'x@y.co' }).send(ctx, msg, { kind: 'email', address: 'a@b.co' });
    expect(r2).toMatchObject({ status: 'failed', detail: 'sendgrid could not be reached: That address is not allowed.' });
  });
});

describe('SMS over provider APIs', () => {
  it('Twilio: form body, basic sign-in, account from the user name', async () => {
    const d = door(() => ({ status: 201, body: JSON.stringify({ sid: 'SM1' }) }));
    const channel = createSmsChannel({ transport: createHttpSmsTransport({ provider: 'twilio', send: d.send, credential: basic('AC123', 'tw-token'), settings: { from: '+15005550006' } }) });
    expect(await channel.send(ctx, msg, { kind: 'sms', address: '+64 21 123 4567' })).toMatchObject({ status: 'sent', messageId: 'SM1' });
    const req = d.sent[0]!;
    expect(req.url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
    expect(Object.fromEntries(new URLSearchParams(req.body!))).toEqual({ To: '+64211234567', From: '+15005550006', Body: 'Assigned to you https://app.example.com/inc/42' });
    expect(req.headers['authorization']).toBe(`Basic ${Buffer.from('AC123:tw-token').toString('base64')}`);
    expect(() => createHttpSmsTransport({ provider: 'twilio', send: d.send, credential: basic('AC1', 'x') })).toThrow(/sending number or a messaging service/);
  });

  it('Vonage and Sinch', async () => {
    const v = door(() => ({ status: 202, body: JSON.stringify({ message_uuid: 'vg-1' }) }));
    expect((await createHttpSmsTransport({ provider: 'vonage', send: v.send, credential: basic('key', 'secret'), settings: { from: '+447700900000' } }).send(ctx, { to: '+64211234567', text: 'hi' })).providerId).toBe('vg-1');
    expect(JSON.parse(v.sent[0]!.body!)).toEqual({ message_type: 'text', channel: 'sms', to: '64211234567', from: '447700900000', text: 'hi' });
    const s = door(() => ({ status: 201, body: JSON.stringify({ id: 'sn-1' }) }));
    expect((await createHttpSmsTransport({ provider: 'sinch', send: s.send, credential: bearer('sinch-t'), settings: { service_plan_id: 'plan9', from: '+12025550123', region: 'eu' } }).send(ctx, { to: '+64211234567', text: 'hi' })).providerId).toBe('sn-1');
    expect(s.sent[0]!.url).toBe('https://eu.sms.api.sinch.com/xms/v1/plan9/batches');
    expect(s.sent[0]!.headers['authorization']).toBe('Bearer sinch-t');
  });
});

/** A scripted mail server behind the SmtpSocket port. */
function mailServer(opts: { starttls?: boolean; auth?: string; password?: string; token?: string } = {}) {
  const log: string[] = [];
  const out: string[] = [];
  let tls = false;
  let inData = false;
  let data = '';
  let pendingLogin: 'user' | 'pass' | null = null;
  let loginUser = '';
  const messages: string[] = [];
  const ehlo = () => ['250-mail.example.com', ...(opts.starttls !== false && !tls ? ['250-STARTTLS'] : []), `250 AUTH ${opts.auth ?? 'PLAIN LOGIN XOAUTH2'}`];
  const connections: Array<{ host: string; port: number; tls: boolean }> = [];
  const handle = (line: string) => {
    log.push(line);
    if (pendingLogin === 'user') {
      loginUser = Buffer.from(line, 'base64').toString();
      pendingLogin = 'pass';
      return out.push('334 UGFzc3dvcmQ6');
    }
    if (pendingLogin === 'pass') {
      pendingLogin = null;
      return out.push(Buffer.from(line, 'base64').toString() === opts.password && loginUser ? '235 ok' : '535 no');
    }
    const [cmd] = line.split(' ');
    switch ((cmd ?? '').toUpperCase()) {
      case 'EHLO': return out.push(...ehlo());
      case 'STARTTLS': return out.push('220 go ahead');
      case 'AUTH': {
        const [, mech, arg] = line.split(' ');
        if (mech === 'PLAIN') return out.push(Buffer.from(arg ?? '', 'base64').toString().split('\u0000')[2] === opts.password ? '235 ok' : '535 bad credentials');
        if (mech === 'LOGIN') { pendingLogin = 'user'; return out.push('334 VXNlcm5hbWU6'); }
        if (mech === 'XOAUTH2') return out.push(Buffer.from(arg ?? '', 'base64').toString().includes(`auth=Bearer ${opts.token}\u0001`) ? '235 ok' : '334 eyJzdGF0dXMiOiI0MDEifQ==');
        return out.push('504 no');
      }
      case 'MAIL': return out.push('250 ok');
      case 'RCPT': return out.push('250 ok');
      case 'DATA': inData = true; return out.push('354 go');
      case 'QUIT': return out.push('221 bye');
      case '': return out.push('535 failed');
      default: return out.push('500 what');
    }
  };
  const connect: SmtpConnect = async (target) => {
    connections.push({ ...target });
    tls = target.tls;
    out.push('220 mail.example.com ESMTP');
    const sock: SmtpSocket = {
      async write(text) {
        if (inData) {
          data += text;
          if (data.endsWith('\r\n.\r\n')) {
            inData = false;
            messages.push(data);
            data = '';
            out.push('250 2.0.0 queued as Q1');
          }
          return;
        }
        for (const l of text.split('\r\n').slice(0, -1)) handle(l);
      },
      async readLine() {
        const l = out.shift();
        if (l === undefined) throw new Error('connection closed');
        return l;
      },
      async startTls() { tls = true; log.push('<tls>'); },
      async close() { log.push('<close>'); },
    };
    return sock;
  };
  return { connect, log, messages, connections, isTls: () => tls };
}

const decodeParts = (raw: string) => [...raw.matchAll(/Content-Transfer-Encoding: base64\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n(?:--|\.\r\n|$)/g)].map((m) => Buffer.from(m[1]!.replace(/\r\n/g, ''), 'base64').toString('utf8'));

describe('SMTP', () => {
  it('upgrades to TLS before signing in, signs in with PLAIN, and sends a MIME message', async () => {
    const server = mailServer({ password: 'pw' });
    const t = createSmtpTransport({ connect: server.connect, credential: basic('desk@example.com', 'pw'), settings: { host: 'smtp.example.com' }, now: () => new Date(Date.UTC(2026, 10, 30, 9, 0)) });
    const channel = createEmailChannel({ transport: t, from: 'Service desk <desk@example.com>' });
    const r = await channel.send(ctx, { ...msg, title: 'Zugewiesen: Störung' } as NotificationMessage, { kind: 'email', address: 'ann@example.com' });
    expect(r.status).toBe('sent');
    expect(r.messageId).toMatch(/^<[0-9a-f-]+@example\.com>$/);
    expect(server.connections).toEqual([{ host: 'smtp.example.com', port: 587, tls: false }]);
    const order = server.log.map((l) => l.split(' ')[0]);
    expect(order.slice(0, 5)).toEqual(['EHLO', 'STARTTLS', '<tls>', 'EHLO', 'AUTH']);
    expect(server.log).toContain('MAIL FROM:<desk@example.com>');
    expect(server.log).toContain('RCPT TO:<ann@example.com>');
    const raw = server.messages[0]!;
    expect(raw).toContain('Subject: =?UTF-8?B?');
    expect(raw).toContain('Date: Mon, 30 Nov 2026 09:00:00 +0000');
    expect(decodeParts(raw)[0]).toBe('INC0042 is yours\n\nhttps://app.example.com/inc/42');
    expect(server.log.at(-1)).toBe('<close>');
  });

  it('refuses a server without STARTTLS before signing in or sending', async () => {
    const server = mailServer({ starttls: false, password: 'pw' });
    const t = createSmtpTransport({ connect: server.connect, credential: basic('u', 'pw'), settings: { host: 'smtp.example.com' } });
    await expect(t.send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' })).rejects.toThrow(/does not offer encryption/);
    expect(server.log.some((l) => l.startsWith('AUTH') || l.startsWith('MAIL'))).toBe(false);
  });

  it('a wrong password is a credential failure; LOGIN is used when PLAIN is not offered', async () => {
    const bad = mailServer({ password: 'right' });
    const err = await createSmtpTransport({ connect: bad.connect, credential: basic('u', 'wrong'), settings: { host: 'h' } }).send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' }).catch((e) => e);
    expect(err).toBeInstanceOf(TransportError);
    expect(err.code).toBe('credential');
    const login = mailServer({ auth: 'LOGIN', password: 'pw' });
    await createSmtpTransport({ connect: login.connect, credential: basic('u', 'pw'), settings: { host: 'h' } }).send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' });
    expect(login.log).toContain('AUTH LOGIN');
  });

  it('signs in with a token (XOAUTH2) on implicit TLS, and sends HTML as multipart', async () => {
    const server = mailServer({ token: 'ya29.tok' });
    const t = createSmtpTransport({ connect: server.connect, credential: bearer('ya29.tok'), settings: { host: 'smtp.gmail.com', security: 'tls', username: 'desk@example.com' } });
    await t.send(ctx, { to: 'a@b.co', from: 'desk@example.com', subject: 'Hi', text: 'plain', html: '<b>rich</b>' });
    expect(server.connections[0]).toEqual({ host: 'smtp.gmail.com', port: 465, tls: true });
    expect(server.log.some((l) => l === 'STARTTLS')).toBe(false);
    const xo = server.log.find((l) => l.startsWith('AUTH XOAUTH2'))!;
    expect(Buffer.from(xo.split(' ')[2]!, 'base64').toString()).toBe('user=desk@example.com\u0001auth=Bearer ya29.tok\u0001\u0001');
    expect(server.messages[0]).toContain('multipart/alternative');
    expect(decodeParts(server.messages[0]!)).toEqual(['plain', '<b>rich</b>']);
    const rejected = mailServer({ token: 'other' });
    await expect(createSmtpTransport({ connect: rejected.connect, credential: bearer('ya29.tok'), settings: { host: 'h', username: 'u@x.co' } }).send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' })).rejects.toThrow(/did not accept the token/);
    expect(() => createSmtpTransport({ connect: server.connect, credential: bearer('t'), settings: { host: 'h' } })).toThrow(/needs the mailbox/);
  });

  it('dot-stuffs and encodes header words', () => {
    expect(dotStuff('a\n.b\n..c')).toBe('a\r\n..b\r\n...c');
    expect(encodeHeaderWord('plain')).toBe('plain');
    const enc = encodeHeaderWord('Störung '.repeat(10));
    expect(enc.split('\r\n ').every((w) => /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/.test(w) && w.length <= 75)).toBe(true);
  });
});

/** The browser's side of RFC 8291: decrypt what the transport sent. */
function browserDecrypt(body: Buffer, ua: ReturnType<typeof createECDH>, auth: Buffer): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const secret = ua.computeSecret(asPublic);
  const ikm = Buffer.from(hkdfSync('sha256', secret, auth, Buffer.concat([Buffer.from('WebPush: info\0'), ua.getPublicKey(), asPublic]), 32));
  const cek = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: aes128gcm\0'), 16));
  const nonce = Buffer.from(hkdfSync('sha256', ikm, salt, Buffer.from('Content-Encoding: nonce\0'), 12));
  const d = createDecipheriv('aes-128-gcm', cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(plain[plain.length - 1]).toBe(2);
  return plain.subarray(0, plain.length - 1).toString('utf8');
}

describe('Web Push with VAPID', () => {
  it('matches the RFC 8291 worked example exactly', () => {
    const b = (s: string) => Buffer.from(s, 'base64url');
    const out = encryptPushPayload(
      { p256dh: 'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4', auth: 'BTBZMqHH6r4Tts7J_aSIgg' },
      Buffer.from('When I grow up, I want to be a watermelon'),
      { ephemeralPrivateKey: b('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'), salt: b('DGv6ra1nlYgDCS1FRnbzlw') },
    );
    expect(out.toString('base64url')).toBe('DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN');
  });

  it('encrypts for the subscribing browser and signs with the VAPID key', async () => {
    const keys = generateVapidKeys();
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const auth = randomBytes(16);
    const subscription = JSON.stringify({ endpoint: 'https://fcm.googleapis.com/fcm/send/abc', keys: { p256dh: ua.getPublicKey().toString('base64url'), auth: auth.toString('base64url') } });
    const posts: Array<{ url: string; headers: Record<string, string>; body: Uint8Array }> = [];
    const t = createWebPushTransport({
      credential: { secrets: { private_key: keys.privateKey }, settings: { public_key: keys.publicKey } },
      settings: { subject: 'mailto:ops@example.com', ttl: '600', urgency: 'high' },
      http: async (url, init) => {
        posts.push({ url, headers: { ...init.headers }, body: init.body });
        return { status: 201, headers: { location: 'https://fcm.googleapis.com/m/1' } };
      },
      now: () => new Date(Date.UTC(2026, 10, 30)),
    });
    const channel = createPushChannel({ transport: t, render: (m) => ({ title: 'New assignment', data: { link: m.deepLink } }) });
    expect(await channel.send(ctx, msg, { kind: 'push', address: subscription })).toMatchObject({ status: 'sent' });
    const p = posts[0]!;
    expect(p.url).toBe('https://fcm.googleapis.com/fcm/send/abc');
    expect(p.headers).toMatchObject({ 'content-encoding': 'aes128gcm', ttl: '600', urgency: 'high' });
    expect(JSON.parse(browserDecrypt(Buffer.from(p.body), ua, auth))).toEqual({ title: 'New assignment', data: { link: 'https://app.example.com/inc/42' } });

    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(p.headers['authorization']!)!;
    expect(m[4]).toBe(keys.publicKey);
    const claims = JSON.parse(Buffer.from(m[2]!, 'base64url').toString());
    expect(claims).toEqual({ aud: 'https://fcm.googleapis.com', exp: Date.UTC(2026, 10, 30) / 1000 + 12 * 3600, sub: 'mailto:ops@example.com' });
    const raw = Buffer.from(keys.publicKey, 'base64url');
    const pub = createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: raw.subarray(1, 33).toString('base64url'), y: raw.subarray(33).toString('base64url') }, format: 'jwk' });
    expect(verify('sha256', Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: 'ieee-p1363' }, Buffer.from(m[3]!, 'base64url'))).toBe(true);
  });

  it('refuses unknown push services, reports gone subscriptions, and checks its settings', async () => {
    const keys = generateVapidKeys();
    const ua = createECDH('prime256v1');
    ua.generateKeys();
    const meta = { p256dh: ua.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') };
    const gone: string[] = [];
    const t = createWebPushTransport({
      credential: { secrets: { private_key: keys.privateKey }, settings: { public_key: keys.publicKey } },
      settings: { subject: 'https://example.com/contact' },
      http: async () => ({ status: 410, headers: {} }),
      onGone: (s) => { gone.push(s.endpoint); },
    });
    await expect(t.send(ctx, { kind: 'push', address: 'https://evil.example.net/push', metadata: meta }, { title: 'x' })).rejects.toThrow(/known push service/);
    await expect(t.send(ctx, { kind: 'push', address: 'http://fcm.googleapis.com/x', metadata: meta }, { title: 'x' })).rejects.toThrow(/known push service/);
    const err = await t.send(ctx, { kind: 'push', address: 'https://updates.push.services.mozilla.com/wpush/v2/abc', metadata: meta }, { title: 'x' }).catch((e) => e);
    expect(err).toMatchObject({ code: 'gone', status: 410 });
    expect(gone).toEqual(['https://updates.push.services.mozilla.com/wpush/v2/abc']);
    await expect(t.send(ctx, { kind: 'push', address: 'https://fcm.googleapis.com/x', metadata: meta }, { title: 'x'.repeat(5000) })).rejects.toThrow(/at most/);
    expect(() => createWebPushTransport({ credential: { secrets: { private_key: keys.privateKey }, settings: { public_key: keys.publicKey } }, settings: { subject: 'ops' } })).toThrow(/contact/);
    expect(() => createWebPushTransport({ credential: { secrets: {}, settings: { public_key: keys.publicKey } }, settings: { subject: 'mailto:a@b.co' } })).toThrow(/private key/);
  });
});

describe('transports from channel rows', () => {
  it('builds each kind of transport from a row and refuses rows that cannot work', async () => {
    const d = door(() => ({ status: 202, headers: { 'x-message-id': 'sg-9' } }));
    const email = transportFromConfig({ provider: 'sendgrid' }, { credential: bearer('k'), send: d.send });
    expect(email.channel).toBe('email');
    const sms = transportFromConfig({ provider: 'twilio', settings: { from: '+15005550006' } }, { credential: basic('AC1', 't'), send: d.send });
    expect(sms.channel).toBe('sms');
    const keys = generateVapidKeys();
    expect(transportFromConfig({ provider: 'web_push', settings: { subject: 'mailto:a@b.co' } }, { credential: { secrets: { private_key: keys.privateKey }, settings: { public_key: keys.publicKey } } }).channel).toBe('push');
    expect(transportFromConfig({ provider: 'smtp', settings: { host: 'h' } }, { credential: basic('u', 'p'), smtpConnect: mailServer().connect }).channel).toBe('email');
    expect(() => transportFromConfig({ provider: 'pigeon' }, { credential: bearer('k'), send: d.send })).toThrow(/not a delivery provider/);
    expect(() => transportFromConfig({ provider: 'smtp', settings: { host: 'h' } }, { credential: basic('u', 'p') })).toThrow(/connector/);
    expect(() => transportFromConfig({ provider: 'sendgrid' }, { credential: bearer('k') })).toThrow(/outbound door/);
    if (email.channel === 'email') expect((await email.transport.send(ctx, { to: 'a@b.co', from: 'x@y.co', subject: 's', text: 't' })).providerId).toBe('sg-9');
  });
});

describe('input parsing stays linear on hostile input', () => {
  it('parses addresses, trims base addresses and checks push contacts without slow patterns', () => {
    expect(parseAddress('Service desk <desk@example.com>')).toEqual({ email: 'desk@example.com', name: 'Service desk' });
    expect(parseAddress(' "Ann Lee" <ann@example.com> ')).toEqual({ email: 'ann@example.com', name: 'Ann Lee' });
    expect(parseAddress('<only@example.com>')).toEqual({ email: 'only@example.com' });
    expect(parseAddress('plain@example.com')).toEqual({ email: 'plain@example.com' });
    expect(base('https://api.example.com///')).toBe('https://api.example.com');
    const started = Date.now();
    parseAddress('\t'.repeat(100_000) + '<');
    expect(base('/'.repeat(100_000) + 'x')).toHaveLength(100_001);
    const keys = generateVapidKeys();
    const cred = { secrets: { private_key: keys.privateKey }, settings: { public_key: keys.publicKey } };
    expect(() => createWebPushTransport({ credential: cred, settings: { subject: 'mailto:' + '!@'.repeat(50_000) } })).toThrow(/contact/);
    expect(() => createWebPushTransport({ credential: cred, settings: { subject: 'mailto:@example.com' } })).toThrow(/contact/);
    expect(() => createWebPushTransport({ credential: cred, settings: { subject: 'https://ops.example.com/contact' } })).not.toThrow();
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
