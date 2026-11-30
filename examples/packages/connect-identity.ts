/**
 * Example: Whose identity a call runs under (@weaveintel/connect/identity)
 *
 * ─── What this shows ────────────────────────────────────────────────────────
 * A connection lists, in order, the WAYS it can call another application, as rows:
 *
 *   1. the person's own sign-in (their connected account, or token exchange from their identity-provider token);
 *   2. impersonation: a trusted account acting as the person's VERIFIED mapped user (an act-as header here);
 *   3. the connection's own account, narrowed in code by an ACCESS DEFINITION (filter ANDed into every read,
 *      results checked, "requested for" set by code on a submit);
 *   4. the browser as the person (driven elsewhere).
 *
 * `resolveCallIdentity` picks the first way that works for THIS person (who comes from the session, never from the
 * model), never falls quietly back to the shared account, and records `ranAs` on the call.
 *
 * ─── When to reach for it ───────────────────────────────────────────────────
 * Whenever an assistant calls another system for a person: so the other system's own rules apply to that person, or,
 * where only a shared account exists, your code enforces the person's scope.
 *
 * Run: npx tsx examples/packages/connect-identity.ts
 */
import assert from 'node:assert/strict'
import type { SendResult, WireRequest } from '@weaveintel/connect'
import { createTokenCache, type CredentialMaterial, type PersonTokenVault } from '@weaveintel/connect/credentials'
import {
  resolveCallIdentity, runOperationAs, verifyIdentityMapping,
  type AccessDefinition, type ConnectionWay, type IdentityMapping, type IdentityPorts, type PersonScope,
} from '@weaveintel/connect/identity'
import type { OperationSpec, RequestMapping } from '@weaveintel/connect/runner'

const json = (status: number, body: unknown): SendResult => ({ ok: true, status, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

// ── The host's side: sealed stores and the door (all pretend; a real host seals at rest and sends through its fetch).
const credentials: Record<string, CredentialMaterial> = {
  'person-oauth': { kind: 'oauth_person', secrets: { client_secret: 'app-client-secret' }, settings: { client_id: 'assistant', token_url: 'https://desk.example.test/oauth/token' } },
  'act-as': { kind: 'bearer_token', secrets: { token: 'trusted-account-token' }, settings: {} },
  'shared': { kind: 'basic', secrets: { password: 'shared-password' }, settings: { username: 'integration' } },
}
const refreshTokens = new Map<string, string>([['alice', 'alice-refresh']]) // Alice connected her account; Bob did not
const vault: PersonTokenVault = {
  get: async (k) => (refreshTokens.has(k.personId) ? { refreshToken: refreshTokens.get(k.personId)! } : undefined),
  put: async (k, r) => { refreshTokens.set(k.personId, r.refreshToken) },
  delete: async (k) => { refreshTokens.delete(k.personId) },
}
const mappings = new Map<string, IdentityMapping>()
const sent: WireRequest[] = []
const send = async (r: WireRequest): Promise<SendResult> => {
  sent.push(r)
  if (r.url.endsWith('/oauth/token')) return json(200, { access_token: 'alice-access', expires_in: 3600 })
  if (r.method === 'POST') return json(201, { result: { number: 'REQ0042' } })
  return json(200, { result: [{ number: 'REQ0001', requested_for: 'u-carol' }, { number: 'REQ0002', requested_for: 'u-dave' }] })
}
const ports: IdentityPorts = { vault, credentials: async (ref) => credentials[ref], mappings: { find: async (who) => mappings.get(who.personId) } }

// ── Rows: the connection's ways, and the access definition for the requests table.
const ways: ConnectionWay[] = [
  { way: 'person_sign_in', credentialRef: 'person-oauth' },
  { way: 'impersonation', credentialRef: 'act-as', accountLabel: 'trusted integration account', recipe: { style: 'header', header: 'X-Act-As-User', value: '{remoteUserId}' } },
]
const requestsAccess: AccessDefinition = {
  key: 'requests',
  read: { target: 'query:q', language: 'servicenow_encoded', anyOf: [[{ field: 'requested_for', operator: '=', value: '{mappedId}' }], [{ field: 'assignment_group', operator: 'IN', value: '{mappedGroups}' }]] },
  results: { output: 'requests', anyOf: [[{ field: 'requested_for', operator: 'eq', value: '{mappedId}' }]] },
  submit: [{ target: 'body:requested_for', value: '{mappedId}' }],
}
const listRequests: OperationSpec = { key: 'list_requests', method: 'GET', baseUrl: 'https://desk.example.test/api', pathTemplate: '/requests', bodyFormat: 'none', idempotency: 'inherently_idempotent', itemsPath: 'result' }
const submitRequest: OperationSpec = { key: 'submit_request', method: 'POST', baseUrl: 'https://desk.example.test/api', pathTemplate: '/requests', bodyFormat: 'json', idempotency: 'none' }
const submitRows: RequestMapping[] = [
  { from: 'input', source: 'summary', target: 'body:short_description' },
  // Code fills this from the session; whatever the model wrote is replaced.
  { from: 'person', source: 'mappedId', target: 'body:requested_for' },
]

async function main(): Promise<void> {
  const cache = createTokenCache()
  const base = { connectionId: 'desk', toolGroup: 'requests', ports, send, cache }

  // 1. Alice connected her account: the call runs as her.
  const alice = await resolveCallIdentity({ ...base, ways, spec: submitRequest, person: { tenantId: 't1', personId: 'alice' } })
  assert.ok(alice.ok)
  assert.deepEqual(alice.ranAs, { way: 'person_sign_in', tenantId: 't1', personId: 'alice' })

  // 2. Bob has not connected and has no mapping yet: "Connect your account", never the shared account.
  const bob = await resolveCallIdentity({ ...base, ways: [...ways, { way: 'shared_filtered', credentialRef: 'shared', toolGroups: ['requests'] }], operation: 'read', accessDefinition: requestsAccess, person: { tenantId: 't1', personId: 'bob' } })
  assert.equal(bob.ok, false)
  assert.equal('refusal' in bob ? bob.refusal : '', 'needs_connect')

  // ... once his mapping is verified from his identity provider's verified email, the trusted account acts as him.
  const verified = verifyIdentityMapping({ claims: { email: 'bob@example.test', email_verified: true }, candidates: [{ id: 'u-bob', email: 'Bob@example.test' }], rule: { by: 'email' }, privilegedRoles: ['admin'] })
  assert.ok(verified.ok)
  mappings.set('bob', verified.mapping)
  const bobAgain = await resolveCallIdentity({ ...base, ways, spec: submitRequest, person: { tenantId: 't1', personId: 'bob' } })
  assert.ok(bobAgain.ok)
  assert.deepEqual(bobAgain.ranAs, { way: 'impersonation', tenantId: 't1', personId: 'bob', remoteUser: 'u-bob', viaAccount: 'trusted integration account' })
  const bobScope: PersonScope = { tenantId: 't1', personId: 'bob', mappedId: 'u-bob' }
  const submitted = await runOperationAs({ spec: submitRequest, request: submitRows, response: [], outputs: [], input: { summary: 'New monitor', requested_for: 'u-ceo' }, settings: {}, send, label: 'Submit a request' }, bobAgain, { person: bobScope })
  assert.equal(submitted.outcome, 'ok')
  assert.equal(sent.at(-1)!.headers['x-act-as-user'], 'u-bob')
  assert.equal(JSON.parse(sent.at(-1)!.body ?? '{}').requested_for, 'u-bob')

  // 3. Carol's tenant only has the shared account, for reads of the requests group: code narrows every call.
  const shared: ConnectionWay[] = [{ way: 'shared_filtered', credentialRef: 'shared', accountLabel: 'integration user', toolGroups: ['requests'] }]
  const carol = await resolveCallIdentity({ ...base, ways: shared, operation: 'read', accessDefinition: requestsAccess, person: { tenantId: 't2', personId: 'carol' } })
  assert.ok(carol.ok)
  const carolScope: PersonScope = { tenantId: 't2', personId: 'carol', mappedId: 'u-carol', mappedGroups: ['Service Desk'] }
  const listed = await runOperationAs({ spec: listRequests, request: [], response: [{ source: 'number', target: 'number', itemOf: 'requests' }, { source: 'requested_for', target: 'requested_for', itemOf: 'requests' }], outputs: [{ name: 'requests' }], input: {}, settings: {}, send, label: 'List requests' }, carol, { person: carolScope, accessDefinition: requestsAccess })
  assert.equal(new URL(sent.at(-1)!.url).searchParams.get('q'), 'requested_for=u-carol^ORassignment_groupINService Desk')
  assert.deepEqual(listed.output, { requests: [{ number: 'REQ0001', requested_for: 'u-carol' }] })
  assert.deepEqual(listed.ranAs, { way: 'shared_filtered', tenantId: 't2', personId: 'carol', viaAccount: 'integration user' })

  // A write there was never accepted by an administrator for this group: refused, nothing sent.
  const carolWrite = await resolveCallIdentity({ ...base, ways: shared, operation: 'write', accessDefinition: requestsAccess, person: { tenantId: 't2', personId: 'carol' } })
  assert.equal('reason' in carolWrite ? carolWrite.reason : '', 'write_not_accepted')

  // No token or password is anywhere in what a model or a log line would see.
  for (const shown of [alice, bobAgain, submitted, listed]) assert.ok(!/alice-access|trusted-account-token|shared-password/.test(JSON.stringify(shown)))
  console.log('connect-identity: ways resolved, mapping verified, access narrowed in code, ranAs recorded.')
}

main().catch((e: unknown) => { console.error(e); process.exit(1) })
