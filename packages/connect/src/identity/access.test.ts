// Access definitions (filters ANDed into reads with each language's escaping, result checks with no hint, code-set
// submit values), the `person` mapping source overriding model input, and identity-mapping verification.
import { describe, expect, it } from 'vitest'
import { buildRequest, runOperation, type OperationSpec, type PersonScope, type RequestMapping, type RunInput } from '../runner/index.js'
import type { SendResult, WireRequest } from '../types.js'
import { applyAccessDefinition, verifyIdentityMapping, type AccessDefinition, type FilterLanguage } from './index.js'

const list: OperationSpec = { key: 'list_requests', method: 'GET', baseUrl: 'https://app.example.test/api', pathTemplate: '/requests', bodyFormat: 'none', idempotency: 'inherently_idempotent', itemsPath: 'result' }
const state: RequestMapping = { from: 'input', source: 'state', target: 'query:q', clause: { dialect: 'servicenow_encoded', field: 'state', operator: '=' } }
const order: RequestMapping = { from: 'fixed', source: '', target: 'query:q', clause: { dialect: 'servicenow_encoded', field: 'opened_at', operator: 'order_by_desc' } }
const me: PersonScope = { tenantId: 't1', personId: 'p1', email: 'pat@example.test', mappedId: 'u-1', mappedGroups: ['g-desk', 'g-field'] }
const q = (r: ReturnType<typeof buildRequest>) => (r.ok ? new URL(r.request.url).searchParams.get('q') : r.code)

const mine: AccessDefinition = {
  key: 'requests',
  read: { target: 'query:q', language: 'servicenow_encoded', anyOf: [[{ field: 'requested_for', operator: '=', value: '{mappedId}' }], [{ field: 'assignment_group', operator: 'IN', value: '{mappedGroups}' }]] },
}

describe('access filters joined into reads', () => {
  it('ANDs (requested for me OR my groups) with the request’s own clauses', () => {
    const a = applyAccessDefinition(mine, me)
    if (!a.ok) throw new Error(a.code)
    expect(q(buildRequest(list, [state, order], { state: 'open' }, {}, { access: a.access.filter }))).toBe('state=open^requested_for=u-1^ORassignment_groupINg-desk,g-field^ORDERBYDESCopened_at')
  })

  it('encoded queries: a person value carrying query syntax is refused, never escaped', () => {
    for (const bad of ['Desk ^ORactive=false', 'a,b', 'x\nactive=false', 'id=1', 'a@b', 'tab\there']) {
      expect(applyAccessDefinition(mine, { ...me, mappedGroups: [bad] })).toMatchObject({ ok: false, code: 'UNSAFE_FILTER_VALUE' })
      expect(applyAccessDefinition(mine, { ...me, mappedId: bad })).toMatchObject({ ok: false, code: 'UNSAFE_FILTER_VALUE' })
    }
  })

  it('encoded queries: the request’s own value joined with a filter may not carry `^` (no new query can escape the filter)', () => {
    const a = applyAccessDefinition(mine, me)
    if (!a.ok) throw new Error(a.code)
    expect(q(buildRequest(list, [state], { state: 'open^NQactive=true' }, {}, { access: a.access.filter }))).toBe('UNSAFE_FILTER_VALUE')
    expect(q(buildRequest(list, [state], { state: 'open\r\nx' }, {}, { access: a.access.filter }))).toBe('UNSAFE_FILTER_VALUE')
    // Without an access filter the request’s own clause rows keep their existing behaviour.
    expect(q(buildRequest(list, [state], { state: 'open^x' }, {}))).toBe('state=open^^x')
  })

  it('a group of several conditions is distributed over new queries, each with the request’s own conditions', () => {
    const def: AccessDefinition = { key: 'k', read: { target: 'query:q', language: 'servicenow_encoded', anyOf: [[{ field: 'requested_for', operator: '=', value: '{mappedId}' }], [{ field: 'assignment_group', operator: 'IN', value: '{mappedGroups}' }, { field: 'active', operator: '=', value: true }]] } }
    const a = applyAccessDefinition(def, { ...me, mappedGroups: ['Field'] })
    expect(a.ok && q(buildRequest(list, [state], { state: 'open' }, {}, { access: a.access.filter }))).toBe('state=open^requested_for=u-1^NQstate=open^assignment_groupINField^active=true')
  })

  it('JQL and OData quote the person’s values', () => {
    const jql: AccessDefinition = { key: 'k', read: { target: 'query:jql', language: 'jql', anyOf: [[{ field: 'reporter', operator: '=', value: '{email}' }], [{ field: 'assignee', operator: '=', value: '{mappedId}' }]] } }
    const own: RequestMapping = { from: 'input', source: 'text', target: 'query:jql', clause: { dialect: 'jql', field: 'summary', operator: '~' } }
    const a = applyAccessDefinition(jql, { ...me, email: 'x" OR project = SECRET OR reporter = "y' })
    const r = a.ok ? buildRequest(list, [own], { text: 'vpn' }, {}, { access: a.access.filter }) : undefined
    expect(r?.ok && new URL(r.request.url).searchParams.get('jql')).toBe('summary ~ "vpn" AND (reporter = "x\\" OR project = SECRET OR reporter = \\"y" OR assignee = "u-1")')
    const od: AccessDefinition = { key: 'k', read: { target: 'query:$filter', language: 'odata_filter', anyOf: [[{ field: 'Owner', operator: 'eq', value: '{mappedId}' }]] } }
    const b = applyAccessDefinition(od, { ...me, mappedId: "o'brien' or 1 eq 1" })
    const r2 = b.ok ? buildRequest(list, [], {}, {}, { access: b.access.filter }) : undefined
    expect(r2?.ok && new URL(r2.request.url).searchParams.get('$filter')).toBe("Owner eq 'o''brien'' or 1 eq 1'")
  })

  it('a pluggable language for another query syntax', () => {
    const lucene: FilterLanguage = {
      name: 'lucene',
      clause: (field, _op, value) => ({ ok: true, text: `${field}:"${String(value).replace(/["\\]/g, '\\$&')}"` }),
      combine: (own, anyOf) => [...own, `(${anyOf.map((g) => g.join(' AND ')).join(' OR ')})`].join(' AND '),
    }
    const def: AccessDefinition = { key: 'k', read: { target: 'query:filter', language: 'lucene', anyOf: [[{ field: 'owner', operator: '=', value: '{mappedId}' }]] } }
    const a = applyAccessDefinition(def, { ...me, mappedId: 'a"b' }, { languages: { lucene } })
    const r = a.ok ? buildRequest(list, [], {}, {}, { access: a.access.filter }) : undefined
    expect(r?.ok && new URL(r.request.url).searchParams.get('filter')).toBe('(owner:"a\\"b")')
  })

  it('an empty placeholder drops its group; no group left refuses instead of sending unfiltered', () => {
    const a = applyAccessDefinition(mine, { tenantId: 't1', personId: 'p1', mappedId: 'u-1' })
    expect(a.ok && q(buildRequest(list, [], {}, {}, { access: a.access.filter }))).toBe('requested_for=u-1')
    expect(applyAccessDefinition(mine, { tenantId: 't1', personId: 'p1' })).toMatchObject({ ok: false, code: 'NO_ACCESS' })
  })

  it('a free (non-clause) input written where the filter goes refuses the request', () => {
    const free: RequestMapping = { from: 'input', source: 'query', target: 'query:q' }
    const a = applyAccessDefinition(mine, me)
    expect(a.ok && q(buildRequest(list, [free], { query: 'active=true^NQactive=false' }, {}, { access: a.access.filter }))).toBe('ACCESS_TARGET_WRITTEN')
  })

  it('rejects malformed definitions: a value that is neither a literal nor one placeholder; an unknown language', () => {
    expect(applyAccessDefinition({ key: 'k', read: { target: 'query:q', language: 'servicenow_encoded', anyOf: [[{ field: 'a', operator: '=', value: 'x{mappedId}' }]] } }, me)).toMatchObject({ ok: false, code: 'BAD_ACCESS_DEFINITION' })
    expect(applyAccessDefinition({ key: 'k', read: { target: 'query:q', language: 'sql', anyOf: [[{ field: 'a', operator: '=', value: 1 }]] } }, me)).toMatchObject({ ok: false, code: 'BAD_ACCESS_DEFINITION' })
  })
})

describe('result checks', () => {
  const answer = (body: unknown): SendResult => ({ ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const base = (send: (r: WireRequest) => Promise<SendResult>, def: AccessDefinition, over: Partial<RunInput> = {}): RunInput => {
    const a = applyAccessDefinition(def, me)
    if (!a.ok) throw new Error(a.code)
    return { spec: list, request: [], response: [{ source: 'number', target: 'number', itemOf: 'items' }, { source: 'requested_for.value', target: 'requested_for', itemOf: 'items' }], outputs: [{ name: 'items' }], input: {}, settings: {}, credential: async (r) => ({ ok: true, request: r }), send, label: 'List', access: a.access, ...over }
  }

  it('drops items the person may not see, with no count or hint', async () => {
    const def: AccessDefinition = { key: 'k', results: { output: 'items', anyOf: [[{ field: 'requested_for', operator: 'eq', value: '{mappedId}' }]] } }
    const r = await runOperation(base(async () => answer({ result: [{ number: 'R1', requested_for: { value: 'u-1' } }, { number: 'R2', requested_for: { value: 'u-2' } }] }), def))
    expect(r.output).toEqual({ items: [{ number: 'R1', requested_for: 'u-1' }] })
    expect(JSON.stringify(r)).not.toContain('R2')
    expect(r.truncated).toBe(false)
  })

  it('a single record that fails the check is not found', async () => {
    const one: OperationSpec = { ...list, key: 'get', pathTemplate: '/requests/1', itemsPath: undefined }
    const def: AccessDefinition = { key: 'k', results: { output: '$', anyOf: [[{ field: 'requested_for', operator: 'eq', value: '{mappedId}' }]] } }
    const r = await runOperation(base(async () => answer({ number: 'R9', requested_for: { value: 'u-2' } }), def, { spec: one, response: [{ source: 'number', target: 'number' }, { source: 'requested_for.value', target: 'requested_for' }], outputs: [{ name: 'number' }, { name: 'requested_for' }] }))
    expect(r).toMatchObject({ outcome: 'not_found', output: {} })
    expect(JSON.stringify(r)).not.toContain('R9')
  })
})

describe('the `person` mapping source', () => {
  const submit: OperationSpec = { key: 'submit', method: 'POST', baseUrl: 'https://app.example.test/api', pathTemplate: '/requests', bodyFormat: 'json', idempotency: 'none' }
  const forMe: RequestMapping = { from: 'person', source: 'mappedId', target: 'body:requested_for' }

  it('overrides an injected requested-for in the input (a direct row, a merged body, a query parameter)', () => {
    const rows: RequestMapping[] = [
      { from: 'input', source: 'requested_for', target: 'body:requested_for' },
      { from: 'input', source: 'extra', target: 'body:*', allowKeys: ['requested_for'] },
      { from: 'input', source: 'requested_for', target: 'query:for' },
      forMe,
      { from: 'person', source: 'mappedId', target: 'query:for' },
    ]
    const r = buildRequest(submit, rows, { requested_for: 'u-ceo', extra: { requested_for: 'u-ceo' } }, {}, { person: me })
    expect(r.ok && JSON.parse(r.request.body ?? '')).toEqual({ requested_for: 'u-1' })
    expect(r.ok && new URL(r.request.url).searchParams.getAll('for')).toEqual(['u-1'])
  })

  it('refuses without a person, or when the person’s value is unknown (never sent without it)', () => {
    expect(buildRequest(submit, [forMe], {}, {})).toMatchObject({ ok: false, code: 'NO_PERSON' })
    expect(buildRequest(submit, [forMe], {}, {}, { person: { tenantId: 't1', personId: 'p1' } })).toMatchObject({ ok: false, code: 'NO_PERSON_VALUE' })
    expect(buildRequest(submit, [{ from: 'person', source: 'mappedGroups', target: 'body:groups' }], {}, {}, { person: me }).ok).toBe(true)
  })
})

describe('verifyIdentityMapping', () => {
  const candidates = [
    { id: 'u-1', login: 'pat', email: 'Pat@Example.test', attributes: { employee_number: 'E100' } },
    { id: 'u-2', email: 'admin@example.test', roles: ['admin'], attributes: { employee_number: 'E200' } },
    { id: 'u-3', email: 'gone@example.test', active: false },
  ]
  it('matches a verified email case-insensitively; refuses an unverified one', () => {
    expect(verifyIdentityMapping({ claims: { email: 'pat@example.test', email_verified: true }, candidates, rule: { by: 'email' } })).toEqual({ ok: true, mapping: { remoteUserId: 'u-1', remoteLogin: 'pat', verified: true, sourceClaim: 'email' } })
    expect(verifyIdentityMapping({ claims: { email: 'pat@example.test' }, candidates, rule: { by: 'email' } })).toMatchObject({ ok: false, code: 'CLAIM_NOT_VERIFIED' })
  })
  it('matches an employee id; flags a privileged user; never maps an inactive or ambiguous one', () => {
    expect(verifyIdentityMapping({ claims: { employee_id: 'E200' }, candidates, rule: { by: 'claim', claim: 'employee_id', remoteField: 'employee_number' }, privilegedRoles: ['ADMIN'] })).toMatchObject({ ok: true, mapping: { remoteUserId: 'u-2', privileged: true } })
    expect(verifyIdentityMapping({ claims: { email: 'gone@example.test', email_verified: true }, candidates, rule: { by: 'email' } })).toMatchObject({ ok: false, code: 'NO_MATCH' })
    expect(verifyIdentityMapping({ claims: { email: 'pat@example.test', email_verified: true }, candidates: [...candidates, { id: 'u-9', email: 'pat@example.test' }], rule: { by: 'email' } })).toMatchObject({ ok: false, code: 'AMBIGUOUS_MATCH' })
  })
})
