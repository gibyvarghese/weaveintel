// The ordered-ways resolver: person's sign-in, impersonation of a verified mapping, the shared account only where
// listed (and never as a quiet fallback), the browser; typed refusals; ranAs on the call; no token anywhere visible.
import { describe, expect, it } from 'vitest'
import { createTokenCache, type CredentialMaterial, type PersonTokenVault } from '../credentials/index.js'
import type { OperationSpec, PersonScope, RequestMapping } from '../runner/index.js'
import type { SendResult, WireRequest } from '../types.js'
import { checkConnectionWays, resolveCallIdentity, runOperationAs, type AccessDefinition, type ConnectionWay, type IdentityMapping, type IdentityPorts, type ResolveCallIdentityInput } from './index.js'

const json = (status: number, body: unknown): SendResult => ({ ok: true, status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

const MATERIALS: Record<string, CredentialMaterial> = {
  person: { kind: 'oauth_person', secrets: {}, settings: { client_id: 'cid', token_url: 'https://id.example.test/token' } },
  shared: { kind: 'basic', secrets: { password: 'shared-password-123' }, settings: { username: 'integration' } },
  actas: { kind: 'bearer_token', secrets: { token: 'privileged-token-456' }, settings: {} },
}

function world(opts: { refresh?: Record<string, string>; mappings?: Record<string, IdentityMapping> } = {}) {
  const refresh = new Map(Object.entries(opts.refresh ?? {}))
  const vault: PersonTokenVault = {
    get: async (k) => { const v = refresh.get(k.personId); return v === undefined ? undefined : { refreshToken: v } },
    put: async (k, r) => { refresh.set(k.personId, r.refreshToken) },
    delete: async (k) => { refresh.delete(k.personId) },
  }
  const sent: WireRequest[] = []
  const send = async (q: WireRequest): Promise<SendResult> => {
    sent.push(q)
    if (q.url === 'https://id.example.test/token') return json(200, { access_token: `person-at-${new URLSearchParams(q.body ?? '').get('refresh_token') ?? ''}`, expires_in: 3600 })
    if (q.url === 'https://app.example.test/api/session') return json(200, { session: { token: 'session-for-user' } })
    return json(200, { result: [] })
  }
  const ports: IdentityPorts = {
    vault,
    credentials: async (ref) => MATERIALS[ref],
    mappings: { find: async (who) => opts.mappings?.[who.personId] },
  }
  return { ports, send, sent }
}

const ways = {
  person: { way: 'person_sign_in', credentialRef: 'person' } as ConnectionWay,
  actAs: { way: 'impersonation', credentialRef: 'actas', accountLabel: 'integration account', recipe: { style: 'header', header: 'X-Act-As', value: '{remoteUserId}' } } as ConnectionWay,
  shared: (groups: string[], writes: string[] = []) => ({ way: 'shared_filtered', credentialRef: 'shared', accountLabel: 'shared account', toolGroups: groups, writesAcceptedFor: writes }) as ConnectionWay,
}

const access: AccessDefinition = {
  key: 'table.requests',
  read: { target: 'query:q', language: 'servicenow_encoded', anyOf: [[{ field: 'requested_for', operator: '=', value: '{mappedId}' }]] },
  submit: [{ target: 'body:requested_for', value: '{mappedId}' }],
}

const resolve = (w: ReturnType<typeof world>, over: Partial<ResolveCallIdentityInput>) => resolveCallIdentity({
  connectionId: 'c1', ways: [], toolGroup: 'requests', operation: 'read', person: { tenantId: 't1', personId: 'p1' }, ports: w.ports, send: w.send, cache: createTokenCache(), ...over,
})

describe('resolveCallIdentity', () => {
  it('way 1: the person’s connected account', async () => {
    const w = world({ refresh: { p1: 'rt1' } })
    const r = await resolve(w, { ways: [ways.person, ways.shared(['requests'])], accessDefinition: access })
    expect(r.ok && r.ranAs).toEqual({ way: 'person_sign_in', tenantId: 't1', personId: 'p1' })
    const applied = r.ok && r.credential ? await r.credential({ method: 'GET', url: 'https://app.example.test/api/x', headers: {} }) : undefined
    expect(applied?.ok && applied.request.headers['authorization']).toBe('Bearer person-at-rt1')
  })

  it('NO quiet fallback: the person must connect, and the shared account is never used instead', async () => {
    const w = world()
    const r = await resolve(w, { ways: [ways.person, ways.shared(['requests'], ['requests'])], accessDefinition: access })
    expect(r).toMatchObject({ ok: false, refusal: 'needs_connect', reason: 'connect' })
    expect(!r.ok && r.tried).toEqual([{ way: 'person_sign_in', reason: 'connect' }, { way: 'shared_filtered', reason: 'no_fallback_from_person' }])
    expect(w.sent).toHaveLength(0)
  })

  it('1 → 2 is allowed (the same person): impersonation of the verified mapping, both identities recorded', async () => {
    const w = world({ mappings: { p1: { remoteUserId: 'u-77', verified: true, sourceClaim: 'email' } } })
    const r = await resolve(w, { ways: [ways.person, ways.actAs] })
    expect(r.ok && r.ranAs).toEqual({ way: 'impersonation', tenantId: 't1', personId: 'p1', remoteUser: 'u-77', viaAccount: 'integration account' })
    const applied = r.ok && r.credential ? await r.credential({ method: 'GET', url: 'https://app.example.test/api/x', headers: {} }) : undefined
    expect(applied?.ok && applied.request.headers).toMatchObject({ 'x-act-as': 'u-77', authorization: 'Bearer privileged-token-456' })
    expect(JSON.stringify(r)).not.toContain('privileged-token-456')
  })

  it('never impersonates a privileged remote user, and does not fall to the shared account either', async () => {
    const w = world({ mappings: { p1: { remoteUserId: 'admin', verified: true, sourceClaim: 'email', privileged: true } } })
    const r = await resolve(w, { ways: [ways.actAs, ways.shared(['requests'])], accessDefinition: access })
    expect(r).toMatchObject({ ok: false, refusal: 'no_mapping', reason: 'privileged' })
  })

  it('no mapping, or an unverified one, means no impersonated call', async () => {
    expect(await resolve(world(), { ways: [ways.actAs] })).toMatchObject({ ok: false, refusal: 'no_mapping', reason: 'no_mapping' })
    expect(await resolve(world({ mappings: { p1: { remoteUserId: 'u', verified: false, sourceClaim: 'email' } } }), { ways: [ways.actAs] })).toMatchObject({ ok: false, refusal: 'no_mapping', reason: 'unverified' })
  })

  it('a mapping value that would break the act-as header is refused', async () => {
    const w = world({ mappings: { p1: { remoteUserId: 'u\r\nx-admin: yes', verified: true, sourceClaim: 'email' } } })
    expect(await resolve(w, { ways: [ways.actAs] })).toMatchObject({ ok: false, refusal: 'no_mapping', reason: 'unusable_mapping' })
  })

  it('the shared account only for listed groups, writes only where accepted, and only with an access definition', async () => {
    const w = world()
    expect(await resolve(w, { ways: [ways.shared(['knowledge'])], accessDefinition: access })).toMatchObject({ ok: false, refusal: 'not_allowed_under_shared', reason: 'group_not_listed' })
    expect(await resolve(w, { ways: [ways.shared(['requests'])], operation: 'write', accessDefinition: access })).toMatchObject({ ok: false, refusal: 'not_allowed_under_shared', reason: 'write_not_accepted' })
    expect(await resolve(w, { ways: [ways.shared(['requests'])] })).toMatchObject({ ok: false, refusal: 'not_allowed_under_shared', reason: 'no_access_definition' })
    const ok = await resolve(w, { ways: [ways.shared(['requests'], ['requests'])], operation: 'write', accessDefinition: access })
    expect(ok.ok && ok.ranAs).toEqual({ way: 'shared_filtered', tenantId: 't1', personId: 'p1', viaAccount: 'shared account' })
  })

  it('read or write comes from the operation’s declared effect (a POST search is a read); undeclared non-GET is a write', async () => {
    const w = world()
    const shared = [ways.shared(['requests'])]
    const search = { method: 'POST' as const, effect: 'reads' as const }
    expect((await resolve(w, { ways: shared, spec: search, accessDefinition: access })).ok).toBe(true)
    expect(await resolve(w, { ways: shared, spec: { method: 'POST' }, accessDefinition: access })).toMatchObject({ ok: false, reason: 'write_not_accepted' })
    expect(await resolve(w, { ways: shared, spec: { method: 'GET', effect: 'sends' }, accessDefinition: access })).toMatchObject({ ok: false, reason: 'write_not_accepted' })
    // Disagreement or nothing said: write (fail closed).
    expect(await resolve(w, { ways: shared, spec: search, operation: 'write', accessDefinition: access })).toMatchObject({ ok: false, reason: 'write_not_accepted' })
    expect(await resolve(w, { ways: shared, operation: undefined, accessDefinition: access })).toMatchObject({ ok: false, reason: 'write_not_accepted' })
  })

  it('a tenant that wants a group under the shared account lists that way first', async () => {
    const r = await resolve(world(), { ways: [ways.shared(['knowledge']), ways.person], toolGroup: 'knowledge', accessDefinition: access })
    expect(r.ok && r.way).toBe('shared_filtered')
    const other = await resolve(world(), { ways: [ways.shared(['knowledge']), ways.person], toolGroup: 'requests', accessDefinition: access })
    expect(other).toMatchObject({ ok: false, refusal: 'needs_connect' })
  })

  it('pre-call impersonation: a session as the user, cached per person, sent in the declared header', async () => {
    const w = world({ mappings: { p1: { remoteUserId: 'u-9', remoteLogin: 'jdoe', verified: true, sourceClaim: 'employee_id' } } })
    const way: ConnectionWay = { way: 'impersonation', credentialRef: 'actas', recipe: { style: 'pre_call', method: 'POST', url: 'https://app.example.test/api/session', body: { user: '{remoteLogin}', reason: 'assistant' }, tokenPath: 'session.token', header: 'X-Session', prefix: 'S ' } }
    const cache = createTokenCache()
    const r = await resolve(w, { ways: [way], cache })
    expect(JSON.parse(w.sent[0]!.body ?? '')).toEqual({ user: 'jdoe', reason: 'assistant' })
    expect(w.sent[0]!.headers['authorization']).toBe('Bearer privileged-token-456')
    const applied = r.ok && r.credential ? await r.credential({ method: 'GET', url: 'https://app.example.test/api/x', headers: {} }) : undefined
    expect(applied?.ok && applied.request.headers['x-session']).toBe('S session-for-user')
    expect(w.sent).toHaveLength(1)
  })

  it('the browser as the person is a way value with no credential', async () => {
    const r = await resolve(world(), { ways: [ways.person, { way: 'browser_as_person' }] })
    expect(r.ok && r.way).toBe('browser_as_person')
    expect(r.ok && r.credential).toBeUndefined()
  })

  it('checks the rows: shared needs groups, impersonation needs a recipe, accepted writes must be listed', () => {
    expect(checkConnectionWays([{ way: 'shared_filtered', credentialRef: 's' }, { way: 'impersonation', credentialRef: 'a' }, { way: 'shared_filtered', credentialRef: 's', toolGroups: ['a'], writesAcceptedFor: ['b'] }])).toHaveLength(3)
  })
})

describe('runOperationAs', () => {
  const submit: OperationSpec = { key: 'submit_request', method: 'POST', baseUrl: 'https://app.example.test/api', pathTemplate: '/requests', bodyFormat: 'json', idempotency: 'none' }
  const rows: RequestMapping[] = [
    { from: 'input', source: 'short_description', target: 'body:short_description' },
    { from: 'input', source: 'extra', target: 'body:*', allowKeys: ['requested_for', 'urgency'] },
  ]
  const me: PersonScope = { tenantId: 't1', personId: 'p1', mappedId: 'u-p1' }

  it('a write under the shared account: requested-for is set by code, whatever the model put in the input', async () => {
    const w = world()
    const id = await resolve(w, { ways: [ways.shared(['requests'], ['requests'])], operation: 'write', accessDefinition: access })
    if (!id.ok) throw new Error('expected a way')
    const result = await runOperationAs({ spec: submit, request: rows, response: [], outputs: [], input: { short_description: 'New laptop', extra: { requested_for: 'u-ceo', urgency: '1' } }, settings: {}, send: w.send, label: 'Submit' }, id, { person: me, accessDefinition: access })
    expect(result.outcome).toBe('ok')
    expect(JSON.parse(w.sent[0]!.body ?? '')).toEqual({ short_description: 'New laptop', requested_for: 'u-p1', urgency: '1' })
    expect(result.ranAs).toEqual({ way: 'shared_filtered', tenantId: 't1', personId: 'p1', viaAccount: 'shared account' })
    expect(JSON.stringify(result)).not.toContain('shared-password-123')
  })

  it('runOperationAs agrees with the resolver: a write never runs under a way chosen for a read; a declared POST search does', async () => {
    const w = world()
    const id = await resolve(w, { ways: [ways.shared(['requests'])], spec: { method: 'POST', effect: 'reads' }, accessDefinition: access })
    if (!id.ok) throw new Error('expected a way')
    expect(id.operation).toBe('read')
    const q: RequestMapping[] = [{ from: 'input', source: 'state', target: 'body:q', clause: { dialect: 'servicenow_encoded', field: 'state', operator: '=' } }]
    const search: OperationSpec = { key: 'search', method: 'POST', effect: 'reads', baseUrl: 'https://app.example.test/api', pathTemplate: '/search', bodyFormat: 'json', idempotency: 'inherently_idempotent' }
    const searchAccess: AccessDefinition = { key: 'search', read: { target: 'body:q', language: 'servicenow_encoded', anyOf: [[{ field: 'requested_for', operator: '=', value: '{mappedId}' }]] } }
    const run = { spec: search, request: q, response: [], outputs: [], input: { state: 'open' }, settings: {}, send: w.send, label: 'Search' }
    const ran = await runOperationAs(run, id, { person: me, accessDefinition: searchAccess })
    expect(ran.outcome).toBe('ok')
    expect(JSON.parse(w.sent.at(-1)!.body ?? '')).toEqual({ q: 'state=open^requested_for=u-p1' })
    expect(await runOperationAs({ ...run, spec: { ...search, effect: undefined } }, id, { person: me, accessDefinition: searchAccess })).toMatchObject({ outcome: 'refused', code: 'RESOLVED_FOR_READ' })
    expect(await runOperationAs({ ...run, spec: { ...search, effect: 'writes' } }, id, { person: me, accessDefinition: searchAccess })).toMatchObject({ outcome: 'refused', code: 'RESOLVED_FOR_READ' })
  })

  it('refuses the shared account without an access definition, and a person other than the one resolved', async () => {
    const w = world()
    const id = await resolve(w, { ways: [ways.shared(['requests'])], accessDefinition: access })
    if (!id.ok) throw new Error('expected a way')
    const get: OperationSpec = { key: 'list', method: 'GET', baseUrl: 'https://app.example.test/api', pathTemplate: '/requests', bodyFormat: 'none', idempotency: 'inherently_idempotent' }
    const run = { spec: get, request: [], response: [], outputs: [], input: {}, settings: {}, send: w.send, label: 'List' }
    expect(await runOperationAs(run, id, { person: me })).toMatchObject({ outcome: 'refused', code: 'NO_ACCESS_DEFINITION' })
    expect(await runOperationAs(run, id, { person: { ...me, personId: 'p2' }, accessDefinition: access })).toMatchObject({ outcome: 'refused', code: 'WRONG_PERSON' })
    const ran = await runOperationAs(run, id, { person: me, accessDefinition: access })
    expect(ran.outcome).toBe('ok')
    expect(new URL(w.sent[0]!.url).searchParams.get('q')).toBe('requested_for=u-p1')
  })
})
