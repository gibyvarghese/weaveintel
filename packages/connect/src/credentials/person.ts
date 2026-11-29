/**
 * Per-person credentials: a token that acts for ONE person, from the host's ports.
 *
 * WHY PORTS
 * A person's refresh token, their identity-provider token, a signing key and a SAML assertion are each held by the
 * host (sealed at rest, in a key service, or minted by its identity provider). The library never stores them and never
 * holds a raw private key: it asks a port, builds the one token request, sends it through the caller's door, and keeps
 * the access token in the in-memory cache keyed by tenant, connection, person and audience, so one person's token can
 * never be handed to another person or tenant.
 *
 * WHAT IT NEVER DOES
 * No token, assertion or sign-in error text goes into a refusal sentence, a code or a log line. A person who has to
 * connect (or sign in again) gets the code `NEEDS_CONNECT` / `NEEDS_SIGN_IN`, never the connection's own account.
 */
import { randomUUID } from 'node:crypto'
import type { ConnectRefusal, Send } from '../types.js'
import { refusal } from '../types.js'
import { settingOf, type PersonCredentialKind } from './catalogue.js'
import type { CredentialMaterial } from './apply.js'
import type { TokenCache } from './token-cache.js'
import { requestToken, type TokenResult } from './token.js'

/** Whose sealed token: one tenant, one person, one connection. */
export interface PersonTokenKey {
  readonly tenantId: string
  readonly personId: string
  readonly connectionId: string
}

/** A person's opened sign-in, as the vault returns it (in memory only). */
export interface PersonTokenRecord {
  readonly refreshToken: string
}

/**
 * Where each person's "connect your account" sign-in is kept, sealed by the host per tenant, person and connection.
 * `put` is called with a rotated refresh token BEFORE the new access token is used; `delete` when the sign-in ended.
 */
export interface PersonTokenVault {
  get(key: PersonTokenKey): Promise<PersonTokenRecord | undefined>
  put(key: PersonTokenKey, record: PersonTokenRecord): Promise<void>
  delete(key: PersonTokenKey): Promise<void>
}

/** The person's identity-provider token, kept sealed by the host at sign-in, for token exchange. */
export interface SubjectTokenSource {
  get(who: { readonly tenantId: string; readonly personId: string }): Promise<{ readonly token: string; readonly tokenType?: string | undefined } | undefined>
}

/**
 * A key-service signer: it signs bytes with a key the library never sees. ES256 signatures are the raw 64-byte
 * `r || s` form (IEEE P1363), as JWS requires.
 */
export interface AssertionSigner {
  readonly algorithm: 'RS256' | 'PS256' | 'ES256'
  readonly keyId?: string | undefined
  sign(data: Uint8Array): Promise<Uint8Array>
}

/** The signer for a key reference (the `key_ref` setting), or undefined when the key service has none. */
export type SignerSource = (keyRef: string) => AssertionSigner | undefined | Promise<AssertionSigner | undefined>

/** A SAML 2.0 assertion (base64url) naming the subject, minted by the host's identity provider. */
export interface SamlAssertionSource {
  get(request: { readonly tenantId: string; readonly personId: string; readonly connectionId: string; readonly subject: string; readonly audience: string }): Promise<string | undefined>
}

/** The ports a per-person credential may use. Each is needed only by the kind that uses it. */
export interface PersonCredentialPorts {
  readonly vault?: PersonTokenVault | undefined
  readonly subjectTokens?: SubjectTokenSource | undefined
  readonly signers?: SignerSource | undefined
  readonly samlAssertions?: SamlAssertionSource | undefined
}

/** The person a call acts for, from the caller's session (never from model input). */
export interface PersonOnCall {
  readonly tenantId: string
  readonly personId: string
  readonly connectionId: string
  /** The verified remote user an assertion names (impersonation); required by `oauth_jwt_bearer` and `oauth_saml_bearer`. */
  readonly subject?: string | undefined
  readonly ports: PersonCredentialPorts
}

/** What obtaining a person's token may use besides the ports. */
export interface PersonTokenContext {
  readonly send: Send
  readonly cache: TokenCache
  readonly now?: (() => Date) | undefined
}

/** The access token (internal: attached to a request by the applier, never returned to a model), or why not. */
export type PersonTokenResult = { readonly ok: true; readonly token: string } | ConnectRefusal

/**
 * The cache key for one person's token: tenant, connection, person, kind, subject, client, audience, scope and
 * resource. Two people (or the same person in two tenants) never share a key.
 */
export function personTokenCacheKey(material: CredentialMaterial, person: Pick<PersonOnCall, 'tenantId' | 'personId' | 'connectionId' | 'subject'>): string {
  const s = (name: string): string => settingOf(material.kind, material.settings, name)
  return JSON.stringify(['person', person.tenantId, person.connectionId, person.personId, material.kind, person.subject ?? '', s('client_id'), s('token_url'), s('audience'), s('scope'), s('resource')])
}

const b64url = (b: Uint8Array): string => Buffer.from(b).toString('base64url')

/** A JWT assertion (RFC 7523 section 3) signed by the key service; `sub` is the mapped remote user. */
export async function signAssertionWith(signer: AssertionSigner, claims: { readonly iss: string; readonly sub: string; readonly aud: string; readonly scope?: string | undefined }, now: Date): Promise<string | undefined> {
  const iat = Math.floor(now.getTime() / 1000)
  const header = { alg: signer.algorithm, typ: 'JWT', ...(signer.keyId === undefined || signer.keyId === '' ? {} : { kid: signer.keyId }) }
  const payload = { iss: claims.iss, sub: claims.sub, aud: claims.aud, iat, exp: iat + 300, jti: randomUUID(), ...(claims.scope === undefined || claims.scope === '' ? {} : { scope: claims.scope }) }
  const input = `${b64url(Buffer.from(JSON.stringify(header)))}.${b64url(Buffer.from(JSON.stringify(payload)))}`
  try {
    const sig = await signer.sign(Buffer.from(input))
    if (sig.byteLength === 0) return undefined
    return `${input}.${b64url(sig)}`
  } catch { return undefined }
}

const missingPort = (what: string): ConnectRefusal => refusal('NO_KEY_SOURCE', `The platform has nowhere to read ${what} from, so nothing was sent.`)

async function fetchFor(kind: PersonCredentialKind, material: CredentialMaterial, person: PersonOnCall, context: PersonTokenContext): Promise<TokenResult> {
  const s = (name: string): string => settingOf(material.kind, material.settings, name)
  const now = context.now ?? (() => new Date())
  const key: PersonTokenKey = { tenantId: person.tenantId, personId: person.personId, connectionId: person.connectionId }
  const clientSecret = material.secrets['client_secret'] ?? ''
  switch (kind) {
    case 'oauth_person': {
      const vault = person.ports.vault
      if (vault === undefined) return missingPort('people’s connected accounts')
      let record: PersonTokenRecord | undefined
      try { record = await vault.get(key) } catch { return refusal('KEY_SOURCE_UNAVAILABLE', 'Your connected account could not be read, so nothing was sent.') }
      if (record === undefined || record.refreshToken === '') return refusal('NEEDS_CONNECT', 'Connect your account to continue.')
      const r = await requestToken(
        { kind: 'oauth_person', secrets: { client_secret: clientSecret, refresh_token: record.refreshToken }, settings: material.settings },
        { type: 'refresh_token' },
        { send: context.send, now, onRotate: async (parts) => { await vault.put(key, { refreshToken: parts['refresh_token'] ?? '' }) } },
      )
      if (!r.ok && r.code === 'NEEDS_RECONNECT') {
        try { await vault.delete(key) } catch { /* the sign-in has ended either way */ }
        return { ...refusal('NEEDS_CONNECT', 'Your connected account has ended. Connect it again to continue.'), ...(r.status === undefined ? {} : { status: r.status }) }
      }
      return r
    }
    case 'oauth_token_exchange': {
      const source = person.ports.subjectTokens
      if (source === undefined) return missingPort('your sign-in')
      let subject: { readonly token: string; readonly tokenType?: string | undefined } | undefined
      try { subject = await source.get({ tenantId: person.tenantId, personId: person.personId }) } catch { subject = undefined }
      if (subject === undefined || subject.token === '') return refusal('NEEDS_SIGN_IN', 'Your sign-in is not available. Sign in again to continue.')
      return requestToken(material, { type: 'token_exchange', subjectToken: subject.token, subjectTokenType: subject.tokenType }, { send: context.send, now })
    }
    case 'oauth_jwt_bearer': {
      if (person.subject === undefined || person.subject === '') return refusal('NO_SUBJECT', 'No verified user in the other application was given, so nothing was sent.')
      if (person.ports.signers === undefined) return missingPort('the signing key')
      let signer: AssertionSigner | undefined
      try { signer = await person.ports.signers(s('key_ref')) } catch { signer = undefined }
      if (signer === undefined) return refusal('NO_KEY', 'The signing key is not available in the key service.')
      const assertion = await signAssertionWith(signer, { iss: s('issuer') || s('client_id'), sub: person.subject, aud: s('audience') || s('token_url'), scope: s('scope_in_assertion') === 'yes' ? s('scope') : undefined }, now())
      if (assertion === undefined) return refusal('NO_KEY', 'The key service could not sign the assertion.')
      return requestToken(material, { type: 'signed_assertion', assertion }, { send: context.send, now })
    }
    case 'oauth_saml_bearer': {
      if (person.subject === undefined || person.subject === '') return refusal('NO_SUBJECT', 'No verified user in the other application was given, so nothing was sent.')
      const source = person.ports.samlAssertions
      if (source === undefined) return missingPort('the SAML assertion')
      let assertion: string | undefined
      try { assertion = await source.get({ tenantId: person.tenantId, personId: person.personId, connectionId: person.connectionId, subject: person.subject, audience: s('audience') || s('token_url') }) } catch { assertion = undefined }
      if (assertion === undefined || assertion === '') return refusal('NO_KEY', 'No SAML assertion could be made for this person.')
      return requestToken(material, { type: 'saml2_bearer', assertion }, { send: context.send, now })
    }
  }
}

/**
 * The person's access token for a per-person kind: from the cache when fresh (per tenant, connection, person and
 * audience), else fetched once through the caller's door.
 */
export async function obtainPersonToken(kind: PersonCredentialKind, material: CredentialMaterial, person: PersonOnCall, context: PersonTokenContext): Promise<PersonTokenResult> {
  const now = context.now ?? (() => new Date())
  let failure: ConnectRefusal | undefined
  const token = await context.cache.get(personTokenCacheKey(material, person), async () => {
    const r = await fetchFor(kind, material, person, context)
    if (!r.ok) { failure = { ok: false, code: r.code, sentence: r.sentence }; throw new Error(r.code) }
    return { token: r.token.accessToken, expiresInSeconds: r.token.expiresInSeconds }
  }, () => now().getTime()).catch(() => undefined)
  if (token === undefined) return failure ?? refusal('KEY_REJECTED', 'The sign-in was not accepted.')
  return { ok: true, token }
}
