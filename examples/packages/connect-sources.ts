/**
 * Example: Zero-copy tables over a query language (@weaveintel/connect/sources)
 *
 * ─── What this shows ────────────────────────────────────────────────────────
 * A connector pack describes, as DATA, one list operation per table (Jira's issue search here), the table's columns
 * (where each value is found, its kind, the remote name a filter uses, an optional choice map), its primary key and a
 * PUSHDOWN DIALECT: per operator a template, the AND/OR joiners and how each kind of value is written as a literal.
 *
 * `createQueryLanguageSource` turns that into the source port schemaWeave's `@schemaweave/virtual` mounts. A read:
 *
 *   1. compiles the part of schemaWeave's condition tree the dialect can write into the filter (`compileFilter`):
 *      values are typed literals, never text, so `x" OR project = SECRET` stays one quoted value;
 *   2. hands back what it could not push as the `residual` (schemaWeave re-applies the whole condition anyway);
 *   3. runs ONE generic runner call (`runOperation`) with the reader's credential and the host's door;
 *   4. refuses rather than return a short answer when the matches need more pages than one read takes.
 *
 * A table that `readsAs: 'person'` (a mailbox, Jira under each person's own sign-in) runs only under that person's own
 * credential: the host's reader opens it for whoever is asking, and there is no fallback to a shared account.
 *
 * Three dialects ship as data (`JQL_DIALECT`, `SERVICENOW_DIALECT`, `ODATA_DIALECT`); a pack may describe its own, which
 * `checkDialect` checks.
 *
 * ─── When to reach for it ───────────────────────────────────────────────────
 * Whenever a platform should count and list another system's records live, as the person asking, without copying them.
 *
 * Run: npx tsx examples/packages/connect-sources.ts
 */
import assert from 'node:assert/strict'
import type { SendResult, WireRequest } from '@weaveintel/connect'
import {
  JQL_DIALECT, SourceReadError, checkDialect, compileFilter, createQueryLanguageSource,
  type PushdownDialect, type QueryLanguageReading, type QueryLanguageTable,
} from '@weaveintel/connect/sources'

// ── The pack's description of Jira's `issue` table (in a real pack this is `sources.json`, installed as rows).
const issue: QueryLanguageTable = {
  table: 'issue', label: 'Jira issues', readsAs: 'person', primaryKey: ['key'], listOutput: 'issues',
  dialect: JQL_DIALECT, filterInput: 'jql', scope: 'project is not EMPTY',
  list: {
    spec: { key: 'jira.source.issue', method: 'POST', baseUrl: 'https://jira.example.test', pathTemplate: '/rest/api/3/search/jql', bodyFormat: 'json', idempotency: 'inherently_idempotent', effect: 'reads', itemsPath: 'issues', paging: { style: 'token_in_body', cursorParam: 'nextPageToken', cursorPath: 'nextPageToken', maxPages: 10 } },
    request: [{ from: 'input', source: 'jql', target: 'body:jql' }, { from: 'fixed', source: 'summary\nstatus\nassignee\nduedate', target: 'body:fields', transform: 'split_lines' }],
  },
  fields: [
    { name: 'key', remote: 'key', type: 'string', filterAs: 'key' },
    { name: 'summary', remote: 'fields.summary', type: 'string' }, // never filtered remotely
    { name: 'status_category', remote: 'fields.status.statusCategory.key', type: 'string', filterAs: 'statusCategory', values: { new: '2', indeterminate: '4', done: '3' }, filterType: 'number' },
    { name: 'assignee_account_id', remote: 'fields.assignee.accountId', type: 'string', filterAs: 'assignee' },
    { name: 'due_date', remote: 'fields.duedate', type: 'date', filterAs: 'duedate' },
  ],
}

// ── "My open issues that are overdue and mention VPN", as schemaWeave's condition tree.
const where = {
  combinator: 'and',
  rules: [
    { field: 'assignee_account_id', operator: '=', value: 'acct-mere' },
    { field: 'status_category', operator: 'in', value: ['new', 'indeterminate'] },
    { field: 'due_date', operator: '<', value: '2026-12-14' },
    { field: 'summary', operator: 'iContains', value: 'vpn' }, // JQL has no case-insensitive contains: stays local
  ],
}
const compiled = compileFilter(JQL_DIALECT, issue.fields, where)
assert.equal(compiled.filter, 'assignee = "acct-mere" AND statusCategory in (2, 4) AND duedate < "2026-12-14"')
assert.deepEqual(compiled.residual, { field: 'summary', operator: 'iContains', value: 'vpn' })

// Values are literals, never text: a value that tries to close the quote stays inside it.
assert.equal(compileFilter(JQL_DIALECT, issue.fields, { field: 'assignee_account_id', operator: '=', value: 'x" OR project = SECRET' }).filter, 'assignee = "x\\" OR project = SECRET"')

// ── A pretend Jira behind the host's door: answers the search and records what was asked.
const asked: WireRequest[] = []
const send = async (r: WireRequest): Promise<SendResult> => {
  asked.push(r)
  const issues = [{ key: 'OPS-1', fields: { summary: 'VPN drops every hour', status: { statusCategory: { key: 'indeterminate' } }, assignee: { accountId: 'acct-mere' }, duedate: '2026-12-12' } }]
  return { ok: true, status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ issues, isLast: true }) }
}

// ── The host's reader: who is asking right now, with THEIR credential (a host reads this from the request it serves).
const asMere: QueryLanguageReading = { as: 'person', settings: {}, label: 'Jira', send, credential: async (q) => ({ ok: true, request: { ...q, headers: { ...q.headers, authorization: 'Bearer mere-token' } } }) }
const source = createQueryLanguageSource([issue], async () => asMere)

const caps = await source.capabilities('issue')
assert.equal(caps.writes, false)
assert.equal(caps.sort, false)
const result = await source.query({ table: 'issue', where })
assert.deepEqual(result.rows.map((r) => r['key']), ['OPS-1'])
assert.equal(JSON.parse(asked[0]!.body ?? '{}').jql, '(project is not EMPTY) AND (assignee = "acct-mere" AND statusCategory in (2, 4) AND duedate < "2026-12-14")')
assert.equal(asked[0]!.headers['authorization'], 'Bearer mere-token')

// ── No quiet fallback: a person's table refuses the workspace's shared connection, and nothing is sent.
const shared = createQueryLanguageSource([issue], { ...asMere, as: 'connection' })
await assert.rejects(shared.query({ table: 'issue', where }), (e: unknown) => e instanceof SourceReadError && e.code === 'NEEDS_PERSON')
assert.equal(asked.length, 1)

// ── A pack may describe its own dialect as data; the checker refuses one that could not be filled safely.
const lucene: PushdownDialect = {
  key: 'lucene_like', label: 'A search service', and: ' AND ', or: ' OR ', group: '({clause})', listSeparator: ' OR ', identifier: 'odata',
  operators: { '=': '{field}:{value}', in: '{field}:({values})', notNull: '_exists_:{field}' }, literals: { string: 'double_quoted', number: 'number' },
}
assert.deepEqual(checkDialect(lucene), [])
assert.equal(compileFilter(lucene, [{ name: 'team', type: 'string', filterAs: 'team' }], { field: 'team', operator: 'in', value: ['ops', 'net'] }).filter, 'team:("ops" OR "net")')
assert.ok(checkDialect({ ...lucene, operators: { '=': '{value}' } }).length > 0)

console.log('connect-sources: Jira issues read in place with JQL, residual kept local, person-only reads enforced.')
