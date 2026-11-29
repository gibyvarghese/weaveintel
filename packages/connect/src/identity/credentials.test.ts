// Per-person credential kinds: connected accounts from a vault, token exchange (RFC 8693 and on-behalf-of), JWT
// assertions signed by a key-service port, SAML bearer; per-person and per-tenant cache isolation; no token ever in a
// refusal.
import { generateKeyPairSync, sign as nodeSign, verify } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { applyCredential, createTokenCache, type AssertionSigner, type CredentialMaterial, type PersonOnCall, type PersonTokenKey, type PersonTokenRecord, type PersonTokenVault } from '../credentials/index.js'
import type { SendResult, WireRequest } from '../types.js'

const json = (status: number, body: unknown): SendResult => ({ ok: true, status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
const form = (q: WireRequest) => Object.fromEntries(new URLSearchParams(q.body ?? ''))
const req: WireRequest = { method: 'GET', url: 'https://app.example.test/api/items', headers: {} }

function memoryVault(initial: Record<string, string> = {}) {
  const rows = new Map<string, string>(Object.entries(initial))
  const k = (key: PersonTokenKey) => `${key.tenantId}/${key.personId}/${key.connectionId}`
  const log: string[] = []
  const vault: PersonTokenVault = {
    async get(key) { const v = rows.get(k(key)); return v === undefined ? undefined : ({ refreshToken: v } satisfies PersonTokenRecord) },
    async put(key, record) { log.push(`put ${k(key)}`); rows.set(k(key), record.refreshToken) },
    async delete(key) { log.push(`delete ${k(key)}`); rows.delete(k(key)) },
  }
  return { vault, rows, log }
}

const personMaterial: CredentialMaterial = { kind: 'oauth_person', secrets: { client_secret: 'client-secret-xyz' }, settings: { client_id: 'cid', token_url: 'https://id.example.test/token', scope: 'read' } }

describe('oauth_person', () => {
  it('a person who has not connected gets NEEDS_CONNECT and nothing is sent', async () => {
    const sent: WireRequest[] = []
    const { vault } = memoryVault()
    const person: PersonOnCall = { tenantId: 't1', personId: 'p1', connectionId: 'c1', ports: { vault } }
    const r = await applyCredential(req, personMaterial, { send: async (q) => { sent.push(q); return json(200, {}) }, cache: createTokenCache(), cacheKey: '', person })
    expect(r).toMatchObject({ ok: false, code: 'NEEDS_CONNECT' })
    expect(sent).toHaveLength(0)
  })

  it('refreshes from the person’s sealed token, stores a rotated one BEFORE use, and attaches the access token', async () => {
    const { vault, rows, log } = memoryVault({ 't1/p1/c1': 'rt-person-1' })
    const sent: WireRequest[] = []
    const send = async (q: WireRequest) => { sent.push(q); log.push('send'); return json(200, { access_token: 'at-person-1', refresh_token: 'rt-person-2', expires_in: 3600 }) }
    const r = await applyCredential(req, personMaterial, { send, cache: createTokenCache(), cacheKey: '', person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', ports: { vault } } })
    expect(r.ok && r.request.headers['authorization']).toBe('Bearer at-person-1')
    expect(form(sent[0]!)).toMatchObject({ grant_type: 'refresh_token', refresh_token: 'rt-person-1', scope: 'read' })
    expect(rows.get('t1/p1/c1')).toBe('rt-person-2')
    expect(log).toEqual(['send', 'put t1/p1/c1'])
  })

  it('an ended sign-in (invalid_grant) deletes the sealed token and asks the person to connect again', async () => {
    const { vault, rows } = memoryVault({ 't1/p1/c1': 'rt-revoked' })
    const r = await applyCredential(req, personMaterial, { send: async () => json(400, { error: 'invalid_grant', error_description: 'rt-revoked is revoked' }), cache: createTokenCache(), cacheKey: '', person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', ports: { vault } } })
    expect(r).toMatchObject({ ok: false, code: 'NEEDS_CONNECT' })
    expect(!r.ok && r.sentence).not.toContain('rt-revoked')
    expect(rows.has('t1/p1/c1')).toBe(false)
  })

  it('caches per person AND per tenant: one person’s token is never another’s', async () => {
    const { vault } = memoryVault({ 't1/p1/c1': 'rt-a', 't1/p2/c1': 'rt-b', 't2/p1/c1': 'rt-c' })
    const cache = createTokenCache()
    let n = 0
    const send = async (q: WireRequest) => json(200, { access_token: `at-for-${form(q)['refresh_token']}-${String(++n)}`, expires_in: 3600 })
    const as = async (tenantId: string, personId: string) => {
      const r = await applyCredential(req, personMaterial, { send, cache, cacheKey: 'IGNORED-shared-key', person: { tenantId, personId, connectionId: 'c1', ports: { vault } } })
      return r.ok ? r.request.headers['authorization'] : r.code
    }
    expect(await as('t1', 'p1')).toBe('Bearer at-for-rt-a-1')
    expect(await as('t1', 'p2')).toBe('Bearer at-for-rt-b-2')
    expect(await as('t2', 'p1')).toBe('Bearer at-for-rt-c-3')
    expect(await as('t1', 'p1')).toBe('Bearer at-for-rt-a-1') // cached, not refetched
    expect(n).toBe(3)
  })

  it('without a person on the call a per-person kind refuses', async () => {
    const r = await applyCredential(req, personMaterial, { send: async () => json(200, {}), cache: createTokenCache(), cacheKey: 'k' })
    expect(r).toMatchObject({ ok: false, code: 'NEEDS_PERSON' })
  })
})

describe('oauth_token_exchange', () => {
  const material: CredentialMaterial = { kind: 'oauth_token_exchange', secrets: { client_secret: 'cs' }, settings: { client_id: 'cid', token_url: 'https://id.example.test/token', audience: 'https://app.example.test', scope: 'items.read', resource: 'https://app.example.test/api' } }
  const subjectTokens = { get: async (who: { tenantId: string; personId: string }) => (who.personId === 'p1' ? { token: 'idp-token-of-p1' } : undefined) }

  it('RFC 8693: the person’s identity-provider token is the subject; audience, scope and resource sent', async () => {
    const sent: WireRequest[] = []
    const r = await applyCredential(req, material, { send: async (q) => { sent.push(q); return json(200, { access_token: 'exchanged-1', issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', expires_in: 600 }) }, cache: createTokenCache(), cacheKey: '', person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', ports: { subjectTokens } } })
    expect(r.ok && r.request.headers['authorization']).toBe('Bearer exchanged-1')
    expect(form(sent[0]!)).toEqual({
      grant_type: 'urn:ietf:params:oauth:grant-type:token-exchange', subject_token: 'idp-token-of-p1', subject_token_type: 'urn:ietf:params:oauth:token-type:access_token',
      audience: 'https://app.example.test', scope: 'items.read', resource: 'https://app.example.test/api',
    })
  })

  it('on-behalf-of variant: the JWT-bearer grant with requested_token_use=on_behalf_of', async () => {
    const sent: WireRequest[] = []
    const obo: CredentialMaterial = { ...material, settings: { ...material.settings, variant: 'on_behalf_of', client_auth: 'client_secret_post', resource: '', audience: '' } }
    await applyCredential(req, obo, { send: async (q) => { sent.push(q); return json(200, { access_token: 'obo-1' }) }, cache: createTokenCache(), cacheKey: '', person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', ports: { subjectTokens } } })
    expect(form(sent[0]!)).toEqual({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: 'idp-token-of-p1', requested_token_use: 'on_behalf_of', scope: 'items.read', client_id: 'cid', client_secret: 'cs' })
  })

  it('no identity-provider token for the person: NEEDS_SIGN_IN, nothing sent', async () => {
    const sent: WireRequest[] = []
    const r = await applyCredential(req, material, { send: async (q) => { sent.push(q); return json(200, {}) }, cache: createTokenCache(), cacheKey: '', person: { tenantId: 't1', personId: 'p9', connectionId: 'c1', ports: { subjectTokens } } })
    expect(r).toMatchObject({ ok: false, code: 'NEEDS_SIGN_IN' })
    expect(sent).toHaveLength(0)
  })
})

describe('oauth_jwt_bearer (signed by a key-service port)', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  const signer: AssertionSigner = { algorithm: 'RS256', keyId: 'kms-key-7', sign: async (data) => nodeSign('sha256', data, privateKey) }
  const material: CredentialMaterial = { kind: 'oauth_jwt_bearer', secrets: {}, settings: { client_id: 'svc-client', token_url: 'https://id.example.test/token', key_ref: 'kms://keys/7', scope: 'mail.read', scope_in_assertion: 'yes' } }

  it('the assertion names the mapped user as subject, is signed by the port, and holds no private key', async () => {
    const sent: WireRequest[] = []
    const refs: string[] = []
    const r = await applyCredential(req, material, {
      send: async (q) => { sent.push(q); return json(200, { access_token: 'as-user-1', expires_in: 3600 }) }, cache: createTokenCache(), cacheKey: '',
      person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', subject: 'remote.user@example.test', ports: { signers: (ref) => { refs.push(ref); return signer } } },
    })
    expect(r.ok && r.request.headers['authorization']).toBe('Bearer as-user-1')
    expect(refs).toEqual(['kms://keys/7'])
    const f = form(sent[0]!)
    expect(f['grant_type']).toBe('urn:ietf:params:oauth:grant-type:jwt-bearer')
    expect(f['scope']).toBeUndefined()
    const [h, p, s] = (f['assertion'] ?? '').split('.')
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT', kid: 'kms-key-7' })
    expect(JSON.parse(Buffer.from(p!, 'base64url').toString())).toMatchObject({ iss: 'svc-client', sub: 'remote.user@example.test', aud: 'https://id.example.test/token', scope: 'mail.read' })
    expect(verify('sha256', Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, 'base64url'))).toBe(true)
  })

  it('refuses without a verified subject, and without a signer', async () => {
    const ctx = { send: async () => json(200, { access_token: 'x' }), cache: createTokenCache(), cacheKey: '' }
    expect(await applyCredential(req, material, { ...ctx, person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', ports: { signers: () => signer } } })).toMatchObject({ ok: false, code: 'NO_SUBJECT' })
    expect(await applyCredential(req, material, { ...ctx, person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', subject: 'u', ports: { signers: () => undefined } } })).toMatchObject({ ok: false, code: 'NO_KEY' })
  })
})

describe('oauth_saml_bearer', () => {
  it('sends the SAML assertion from the port as the RFC 7522 grant', async () => {
    const sent: WireRequest[] = []
    const asked: unknown[] = []
    const material: CredentialMaterial = { kind: 'oauth_saml_bearer', secrets: { client_secret: 'cs' }, settings: { client_id: 'cid', token_url: 'https://id.example.test/token' } }
    const r = await applyCredential(req, material, {
      send: async (q) => { sent.push(q); return json(200, { access_token: 'saml-at' }) }, cache: createTokenCache(), cacheKey: '',
      person: { tenantId: 't1', personId: 'p1', connectionId: 'c1', subject: 'u-42', ports: { samlAssertions: { get: async (q) => { asked.push(q); return 'PHNhbWw-assertion' } } } },
    })
    expect(r.ok && r.request.headers['authorization']).toBe('Bearer saml-at')
    expect(form(sent[0]!)).toMatchObject({ grant_type: 'urn:ietf:params:oauth:grant-type:saml2-bearer', assertion: 'PHNhbWw-assertion', client_id: 'cid' })
    expect(asked).toEqual([{ tenantId: 't1', personId: 'p1', connectionId: 'c1', subject: 'u-42', audience: 'https://id.example.test/token' }])
  })
})
