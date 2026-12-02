// SPDX-License-Identifier: MIT
/**
 * Email through a mail server (SMTP), signing in with the connection's credential.
 *
 * --- For someone new to this ---
 * SMTP is a short conversation: the server greets, the client says hello (EHLO), switches the connection to
 * encryption (STARTTLS, or the connection was encrypted from the start on port 465), signs in (AUTH), names the
 * sender and recipient, and sends the message after DATA. This module speaks that conversation and writes the
 * message (MIME). It opens no socket itself: the host passes `connect`, which opens one through its own outbound
 * door and can upgrade it to TLS. So egress rules, certificate checks and timeouts stay the host's.
 *
 * It never signs in or sends a message over an unencrypted connection: a server that does not offer STARTTLS is
 * refused before anything is sent. Credentials: `basic` signs in with AUTH PLAIN (or LOGIN); a token kind
 * (`bearer_token`, `oauth_client`, `oauth_refresh`) signs in with XOAUTH2, the way Microsoft 365 and Google expect;
 * `none` sends without signing in (a relay that trusts the network).
 */
import { randomUUID } from 'node:crypto';
import { applyCredential, createTokenCache, type CredentialMaterial, type TokenCache } from '@weaveintel/connect/credentials';
import type { Send } from '@weaveintel/connect';
import type { EmailEnvelope, EmailTransport } from '../channels-email-sms-teams.js';
import { parseAddress } from './email-api.js';
import { TransportError } from './errors.js';
import { checkProviderConnection, providerSetting } from './providers.js';

/** A connection to a mail server, opened by the host. Lines are text; the module adds and expects CRLF. */
export interface SmtpSocket {
  /** Write text exactly as given. */
  write(data: string): Promise<void>;
  /** The next line from the server, without its line ending. Rejects when the connection closes. */
  readLine(): Promise<string>;
  /** Upgrade this connection to TLS (STARTTLS), checking the server certificate for the host name. */
  startTls(): Promise<void>;
  close(): Promise<void>;
}

/** Opens a connection: `tls` true means encrypted from the start (port 465). */
export type SmtpConnect = (target: { readonly host: string; readonly port: number; readonly tls: boolean }) => Promise<SmtpSocket>;

export interface SmtpTransportOptions {
  readonly connect: SmtpConnect;
  readonly credential: CredentialMaterial;
  /** `host`, `port`, `security` (`starttls` or `tls`), `helo_name`, and `username` for a token sign-in. */
  readonly settings: Readonly<Record<string, string>>;
  /** The host's outbound door, for credential kinds that fetch tokens. */
  readonly send?: Send;
  readonly cache?: TokenCache;
  readonly cacheKey?: string;
  readonly onRotate?: (parts: Readonly<Record<string, string>>) => Promise<void>;
  /** Clock for the Date header. */
  readonly now?: () => Date;
}

const B64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const ASCII_ADDR = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/;

/** Encode a header value as RFC 2047 words when it is not plain ASCII. */
export function encodeHeaderWord(value: string): string {
  const clean = value.replace(/[\r\n]+/g, ' ');
  if (/^[\x20-\x7e]*$/.test(clean)) return clean;
  // Encode in chunks so no encoded word passes 75 characters.
  const words: string[] = [];
  let chunk = '';
  for (const ch of clean) {
    if (Buffer.byteLength(chunk + ch, 'utf8') > 45) {
      words.push(`=?UTF-8?B?${B64(chunk)}?=`);
      chunk = '';
    }
    chunk += ch;
  }
  if (chunk) words.push(`=?UTF-8?B?${B64(chunk)}?=`);
  return words.join('\r\n ');
}

function formatAddress(raw: string): string {
  const a = parseAddress(raw);
  return a.name ? `${encodeHeaderWord(a.name.replace(/"/g, ''))} <${a.email}>` : a.email;
}

const wrap76 = (b64: string): string => b64.replace(/.{1,76}/g, (l) => `${l}\r\n`);

/** Write the whole message (headers and MIME body) for an envelope. */
export function buildMimeMessage(e: EmailEnvelope, opts: { readonly messageId: string; readonly date: Date }): string {
  const headers: string[] = [
    `From: ${formatAddress(e.from)}`,
    `To: ${e.to}`,
    `Subject: ${encodeHeaderWord(e.subject)}`,
    `Date: ${opts.date.toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: ${opts.messageId}`,
    'MIME-Version: 1.0',
  ];
  for (const [name, value] of Object.entries(e.headers ?? {})) {
    if (!/^[!-9;-~]+$/.test(name) || /^(from|to|subject|date|message-id|mime-version|content-type|content-transfer-encoding|bcc|cc)$/i.test(name)) continue;
    headers.push(`${name}: ${encodeHeaderWord(value)}`);
  }
  const textPart = ['Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap76(B64(e.text))].join('\r\n');
  if (!e.html) return `${headers.join('\r\n')}\r\n${textPart}`;
  const boundary = `=_wi_${randomUUID().replace(/-/g, '')}`;
  const htmlPart = ['Content-Type: text/html; charset=utf-8', 'Content-Transfer-Encoding: base64', '', wrap76(B64(e.html))].join('\r\n');
  return [
    ...headers,
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    textPart,
    `--${boundary}`,
    htmlPart,
    `--${boundary}--`,
    '',
  ].join('\r\n');
}

/** Lines that start with a dot get one more (RFC 5321 §4.5.2); line endings become CRLF. */
export function dotStuff(message: string): string {
  return message.replace(/\r?\n/g, '\r\n').split('\r\n').map((l) => (l.startsWith('.') ? `.${l}` : l)).join('\r\n');
}

interface Reply {
  readonly code: number;
  readonly lines: readonly string[];
}

async function readReply(sock: SmtpSocket): Promise<Reply> {
  const lines: string[] = [];
  for (let i = 0; i < 100; i += 1) {
    const line = await sock.readLine();
    lines.push(line.slice(4));
    if (!/^\d{3}[ -]/.test(line) && !/^\d{3}$/.test(line)) throw new TransportError('bad_answer', 'The mail server sent something that is not an SMTP reply.');
    if (line.length < 4 || line[3] === ' ') return { code: Number(line.slice(0, 3)), lines };
  }
  throw new TransportError('bad_answer', 'The mail server’s reply did not end.');
}

/** A token for XOAUTH2: put the credential on a placeholder request and read the bearer token off it. */
async function tokenFor(opts: SmtpTransportOptions, cache: TokenCache, cacheKey: string): Promise<string> {
  const send: Send = opts.send ?? (async () => ({ ok: false, kind: 'refused', code: 'NO_DOOR', sentence: 'No outbound door was given for the token request.' }));
  const applied = await applyCredential({ method: 'POST', url: 'https://smtp.invalid/', headers: {} }, opts.credential, {
    send, cache, cacheKey,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.onRotate ? { onRotate: opts.onRotate } : {}),
  });
  if (!applied.ok) throw new TransportError('credential', applied.sentence);
  const auth = applied.request.headers['authorization'] ?? '';
  const token = auth.replace(/^Bearer\s+/i, '');
  if (!token || token === auth) throw new TransportError('credential', 'The connection’s credential did not give a token to sign in to the mail server with.');
  return token;
}

/**
 * An email transport over SMTP. One connection per message. Use it with `createEmailChannel({ transport, from })`.
 */
export function createSmtpTransport(opts: SmtpTransportOptions): EmailTransport {
  checkProviderConnection('smtp', opts.credential.kind, opts.settings);
  const s = (n: string) => providerSetting('smtp', opts.settings, n);
  const host = s('host');
  const security = s('security');
  if (security !== 'starttls' && security !== 'tls') throw new TransportError('settings', 'The mail server’s encryption must be starttls or tls.');
  const port = Number(opts.settings['port'] || (security === 'tls' ? '465' : '587'));
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TransportError('settings', 'The mail server’s port is not a port number.');
  const kind = opts.credential.kind;
  const tokenKind = kind === 'bearer_token' || kind === 'oauth_client' || kind === 'oauth_refresh';
  if (tokenKind && !(opts.settings['username'] ?? '')) throw new TransportError('settings', 'Signing in to a mail server with a token needs the mailbox (username) it signs in as.');
  const cache = opts.cache ?? createTokenCache();
  const cacheKey = opts.cacheKey ?? `notifications:smtp:${host}:${opts.settings['username'] ?? opts.credential.settings['username'] ?? ''}`;
  const now = opts.now ?? (() => new Date());

  return {
    async send(_ctx, envelope) {
      const from = parseAddress(envelope.from).email;
      if (!ASCII_ADDR.test(from) || !ASCII_ADDR.test(envelope.to)) throw new TransportError('settings', 'The sender and recipient must be plain addresses.');
      const domain = from.split('@')[1] ?? 'localhost';
      const messageId = `<${randomUUID()}@${domain}>`;
      const sock = await opts.connect({ host, port, tls: security === 'tls' });
      const expect = async (want: number | readonly number[], step: string): Promise<Reply> => {
        const r = await readReply(sock);
        const ok = typeof want === 'number' ? r.code === want : want.includes(r.code);
        if (!ok) {
          const code = r.code === 535 || r.code === 534 ? 'credential' : 'rejected';
          throw new TransportError(code, `The mail server refused ${step} (${r.code}).`, r.code);
        }
        return r;
      };
      const say = (line: string) => sock.write(`${line}\r\n`);
      let quit = false;
      try {
        await expect(220, 'the connection');
        const helo = s('helo_name');
        await say(`EHLO ${helo}`);
        let ehlo = await expect(250, 'EHLO');
        if (security === 'starttls') {
          if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new TransportError('refused', 'The mail server does not offer encryption (STARTTLS), so nothing was sent.');
          await say('STARTTLS');
          await expect(220, 'STARTTLS');
          await sock.startTls();
          await say(`EHLO ${helo}`);
          ehlo = await expect(250, 'EHLO');
        }
        const authLine = ehlo.lines.find((l) => /^AUTH[ =]/i.test(l)) ?? '';
        const mechs = new Set(authLine.replace(/^AUTH[ =]/i, '').toUpperCase().split(/\s+/).filter(Boolean));
        if (kind === 'basic') {
          const user = opts.credential.settings['username'] ?? '';
          const pass = opts.credential.secrets['password'] ?? '';
          if (!pass) throw new TransportError('credential', 'The password has not been stored yet.');
          if (mechs.has('PLAIN')) {
            await say(`AUTH PLAIN ${B64(`\u0000${user}\u0000${pass}`)}`);
            await expect(235, 'the sign-in');
          } else if (mechs.has('LOGIN')) {
            await say('AUTH LOGIN');
            await expect(334, 'the sign-in');
            await say(B64(user));
            await expect(334, 'the sign-in');
            await say(B64(pass));
            await expect(235, 'the sign-in');
          } else {
            throw new TransportError('refused', 'The mail server offers no password sign-in this platform can use (PLAIN or LOGIN).');
          }
        } else if (tokenKind) {
          if (!mechs.has('XOAUTH2')) throw new TransportError('refused', 'The mail server does not offer token sign-in (XOAUTH2).');
          const token = await tokenFor(opts, cache, cacheKey);
          await say(`AUTH XOAUTH2 ${B64(`user=${opts.settings['username']}\u0001auth=Bearer ${token}\u0001\u0001`)}`);
          const r = await readReply(sock);
          if (r.code === 334) {
            // The server sent an error challenge: answer empty to get the final status, then fail.
            await say('');
            await readReply(sock).catch(() => undefined);
            cache.drop(cacheKey);
            throw new TransportError('credential', 'The mail server did not accept the token.');
          }
          if (r.code !== 235) {
            cache.drop(cacheKey);
            throw new TransportError('credential', `The mail server refused the sign-in (${r.code}).`, r.code);
          }
        }
        await say(`MAIL FROM:<${from}>`);
        await expect(250, 'the sender');
        await say(`RCPT TO:<${envelope.to}>`);
        await expect([250, 251], 'the recipient');
        await say('DATA');
        await expect(354, 'the message');
        await sock.write(`${dotStuff(buildMimeMessage(envelope, { messageId, date: now() }))}\r\n.\r\n`);
        await expect(250, 'the message');
        await say('QUIT');
        quit = true;
        await readReply(sock).catch(() => undefined);
        return { providerId: messageId };
      } finally {
        if (!quit) await say('QUIT').catch(() => undefined);
        await sock.close().catch(() => undefined);
      }
    },
  };
}
