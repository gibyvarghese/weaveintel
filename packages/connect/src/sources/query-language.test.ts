// Zero copy over a query-language list operation (FRAMEWORK 4.2): Jira issues by JQL, ServiceNow incidents by encoded
// query, a mailbox by OData $filter. Every read is one runner call through the given door, replayed from recordings
// made from each vendor's documentation; the filter is compiled from schemaWeave's condition tree with the dialect.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { checkRecording, createReplaySend, type Recording } from '../replay/index.js'
import type { WireRequest } from '../types.js'
import { JQL_DIALECT, ODATA_DIALECT, SERVICENOW_DIALECT } from './dialect.js'
import { checkQueryLanguageTable, createQueryLanguageSource, queryLanguageFilter, type QueryLanguageReading, type QueryLanguageTable } from './query-language.js'
import { SourceReadError } from './virtual.js'

const recording = (file: string): Recording => JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', file), 'utf8')) as Recording
const JIRA = recording('jira-issues.recording.json')
const SERVICENOW = recording('servicenow-incidents.recording.json')
const GRAPH = recording('graph-messages.recording.json')

/** Jira's `issue` table, described the way a connector pack describes it. */
const issue: QueryLanguageTable = {
  table: 'issue', label: 'Jira issues', readsAs: 'person', primaryKey: ['key'], filterInput: 'jql', dialect: JQL_DIALECT, scope: 'project is not EMPTY', listOutput: 'issues',
  list: {
    spec: {
      key: 'jira.source.issue', method: 'POST', baseUrl: 'https://jira.example.test', pathTemplate: '/rest/api/3/search/jql', bodyFormat: 'json', idempotency: 'inherently_idempotent', effect: 'reads',
      itemsPath: 'issues', paging: { style: 'token_in_body', cursorParam: 'nextPageToken', cursorPath: 'nextPageToken', maxPages: 2 },
      outcomes: [{ status: 401, outcome: 'forbidden' }, { status: 403, outcome: 'forbidden' }],
    },
    request: [
      { from: 'input', source: 'jql', target: 'body:jql' },
      { from: 'fixed', source: 'summary\nstatus\nissuetype\nassignee\nreporter\nduedate\npriority\nproject\nupdated', target: 'body:fields', transform: 'split_lines' },
      { from: 'fixed', source: '2', target: 'body:maxResults', transform: 'number' },
    ],
  },
  fields: [
    { name: 'key', remote: 'key', type: 'string', filterAs: 'key' },
    { name: 'summary', remote: 'fields.summary', type: 'string' },
    { name: 'issue_type', remote: 'fields.issuetype.name', type: 'string', filterAs: 'issuetype' },
    { name: 'status', remote: 'fields.status.name', type: 'string', filterAs: 'status' },
    { name: 'status_category', remote: 'fields.status.statusCategory.key', type: 'string', filterAs: 'statusCategory', values: { new: '2', indeterminate: '4', done: '3' }, filterType: 'number' },
    { name: 'assignee_account_id', remote: 'fields.assignee.accountId', type: 'string', filterAs: 'assignee' },
    { name: 'assignee_email', remote: 'fields.assignee.emailAddress', type: 'string' },
    { name: 'reporter_account_id', remote: 'fields.reporter.accountId', type: 'string', filterAs: 'reporter' },
    { name: 'due_date', remote: 'fields.duedate', type: 'date', filterAs: 'duedate' },
    { name: 'priority', remote: 'fields.priority.name', type: 'string', filterAs: 'priority' },
    { name: 'project_key', remote: 'fields.project.key', type: 'string', filterAs: 'project' },
    { name: 'updated_at', remote: 'fields.updated', type: 'datetime', filterAs: 'updated' },
  ],
}

/** A reading as the person, signing every request with their own token. */
const asPerson = (send: QueryLanguageReading['send'], token = 'tok-mere'): QueryLanguageReading => ({
  as: 'person', settings: {}, label: 'Jira', send,
  credential: async (q: WireRequest) => ({ ok: true as const, request: { ...q, headers: { ...q.headers, authorization: `Bearer ${token}` } } }),
})

const mine = { combinator: 'and', rules: [{ field: 'assignee_account_id', operator: '=', value: 'acct-mere' }, { field: 'status_category', operator: 'in', value: ['new', 'indeterminate'] }] }

describe('the recordings', () => {
  it('say where they came from, are scrubbed and hold nothing secret', () => {
    for (const r of [JIRA, SERVICENOW, GRAPH]) expect(checkRecording(r)).toEqual([])
  })
})

describe('Jira issues, read in place with JQL', () => {
  it('describes the table, read-only, and the operators it can push', async () => {
    const src = createQueryLanguageSource([issue], asPerson(createReplaySend(JIRA).send))
    const schema = await src.describeSchema('issue')
    expect(schema.primaryKey).toEqual(['key'])
    expect(schema.fields.map((f) => f.name)).toEqual(['key', 'summary', 'issue_type', 'status', 'status_category', 'assignee_account_id', 'assignee_email', 'reporter_account_id', 'due_date', 'priority', 'project_key', 'updated_at'])
    expect(schema.fields.find((f) => f.name === 'due_date')).toEqual({ name: 'due_date', nativeType: 'date', nullable: true })
    expect(schema.fields.find((f) => f.name === 'key')?.nullable).toBe(false)
    expect(await src.capabilities('issue')).toEqual({ filter: true, sort: false, pagination: false, writes: false, operators: ['=', '!=', 'in', 'notIn', '<', '<=', '>', '>=', 'null', 'notNull'] })
    expect(checkQueryLanguageTable(issue)).toEqual([])
  })

  it('“my open issues”: one JQL from the condition tree, every page followed, the person’s own token on each', async () => {
    const replay = createReplaySend(JIRA)
    const src = createQueryLanguageSource([issue], asPerson(replay.send))
    const r = await src.query({ table: 'issue', where: mine })
    expect(replay.used()).toEqual(['my open issues, first page', 'my open issues, second page'])
    for (const q of replay.requests()) expect(q.headers['authorization']).toBe('Bearer tok-mere')
    expect(r.rows.map((x) => [x['key'], x['status_category'], x['assignee_account_id'], x['due_date']])).toEqual([
      ['OPS-1', 'indeterminate', 'acct-mere', '2026-12-12'], ['OPS-4', 'new', 'acct-mere', '2026-12-20'], ['OPS-7', 'new', 'acct-mere', null],
    ])
    expect(r.rows[0]).toEqual({
      key: 'OPS-1', summary: 'VPN drops every hour', issue_type: 'Task', status: 'In Progress', status_category: 'indeterminate', assignee_account_id: 'acct-mere',
      assignee_email: 'mere@example.com', reporter_account_id: 'acct-ana', due_date: '2026-12-12', priority: 'High', project_key: 'OPS', updated_at: '2026-12-10T09:30:00.000+1300',
    })
    expect(r.residual).toBeUndefined() // the whole condition went to Jira
  })

  it('“overdue”: a date pushed as a quoted date; a rule JQL cannot take comes back as the residual', async () => {
    const replay = createReplaySend(JIRA)
    const src = createQueryLanguageSource([issue], asPerson(replay.send))
    const where = { combinator: 'and', rules: [...mine.rules, { field: 'due_date', operator: '<', value: '2026-12-14' }, { field: 'summary', operator: 'iContains', value: 'vpn' }] }
    const r = await src.query({ table: 'issue', where })
    expect(replay.used()).toEqual(['my overdue issues'])
    expect(r.rows.map((x) => x['key'])).toEqual(['OPS-1'])
    expect(r.residual).toEqual({ field: 'summary', operator: 'iContains', value: 'vpn' })
  })

  it('“unassigned”: an empty check is written `is EMPTY`, and the empty assignee reads back as null', async () => {
    const replay = createReplaySend(JIRA)
    const r = await createQueryLanguageSource([issue], asPerson(replay.send)).query({ table: 'issue', where: { field: 'assignee_account_id', operator: 'null' } })
    expect(replay.used()).toEqual(['unassigned issues'])
    expect(r.rows).toHaveLength(1)
    expect(r.rows[0]?.['assignee_account_id']).toBeNull()
    expect(r.rows[0]?.['assignee_email']).toBeNull()
  })

  it('refuses rather than answer short when the matches need more pages than one read takes', async () => {
    const src = createQueryLanguageSource([issue], asPerson(createReplaySend(JIRA).send))
    const err = await src.query({ table: 'issue' }).catch((e: unknown) => e)
    expect(err).toBeInstanceOf(SourceReadError)
    expect((err as SourceReadError).code).toBe('TOO_MANY_ROWS')
    expect((err as Error).message).toBe('Jira issues has more matching records than one read takes (2 pages). Ask a narrower question.')
  })

  it('gets one issue by its key', async () => {
    const src = createQueryLanguageSource([issue], asPerson(createReplaySend(JIRA).send))
    expect((await src.get('issue', 'OPS-7'))?.['summary']).toBe('Laptop will not boot')
  })

  it('a person whose sign-in Jira refuses gets the runner’s sentence, never someone else’s rows', async () => {
    const src = createQueryLanguageSource([issue], asPerson(createReplaySend(JIRA).send, 'tok-old'))
    await expect(src.query({ table: 'issue', where: { field: 'assignee_account_id', operator: 'null' } })).rejects.toThrow(/not allowed/)
  })

  it('a table read as each person never runs under the workspace’s connection, and the reader’s refusal reaches the caller', async () => {
    const send = createReplaySend(JIRA)
    const shared = createQueryLanguageSource([issue], { ...asPerson(send.send), as: 'connection' })
    const err = await shared.query({ table: 'issue', where: mine }).catch((e: unknown) => e)
    expect((err as SourceReadError).code).toBe('NEEDS_PERSON')
    expect(send.requests()).toHaveLength(0) // nothing left
    const notConnected = createQueryLanguageSource([issue], async () => { throw new SourceReadError('NEEDS_CONNECT', 'Connect your Jira account to see these.') })
    await expect(notConnected.query({ table: 'issue', where: mine })).rejects.toThrow('Connect your Jira account to see these.')
  })

  it('opens a reading per read, for whoever the host is serving at that moment', async () => {
    const opened: string[] = []
    const replay = createReplaySend(JIRA)
    const src = createQueryLanguageSource([issue], async (t) => { opened.push(t.table); return asPerson(replay.send) })
    await src.query({ table: 'issue', where: mine })
    await src.query({ table: 'issue', where: { field: 'assignee_account_id', operator: 'null' } })
    expect(opened).toEqual(['issue', 'issue'])
  })

  it('a reading may carry the list operation as its workspace has it: that address and those rows are used', async () => {
    const urls: string[] = []
    const send: QueryLanguageReading['send'] = async (q) => { urls.push(q.url); return { ok: true, status: 200, headers: {}, body: JSON.stringify({ issues: [{ key: 'ACME-1', fields: {} }] }) } }
    const list = { ...issue.list, spec: { ...issue.list.spec, baseUrl: 'https://acme.atlassian.example.test', paging: { style: 'none' as const } } }
    const src = createQueryLanguageSource([issue], { ...asPerson(send), list })
    const { rows } = await src.query({ table: 'issue', where: mine })
    expect(urls).toEqual(['https://acme.atlassian.example.test/rest/api/3/search/jql'])
    expect(rows.map((r) => r['key'])).toEqual(['ACME-1'])
  })

  it('is read-only and knows only its own tables', async () => {
    const src = createQueryLanguageSource([issue], asPerson(createReplaySend(JIRA).send))
    await expect(src.create('issue', { summary: 'x' })).rejects.toThrow('Jira issues is read in place here; records are added through its tools.')
    await expect(src.update('issue', 'OPS-1', { summary: 'x' })).rejects.toThrow(/changed through its tools/)
    await expect(src.query({ table: 'comment' })).rejects.toThrow('There is no connected table called “comment”.')
    expect(() => createQueryLanguageSource([issue, issue], asPerson(createReplaySend(JIRA).send))).toThrow(/twice/)
  })

  it('a table check catches a pack’s mistakes', () => {
    const bad: QueryLanguageTable = {
      ...issue, filterInput: 'query', primaryKey: ['id'], readsAs: 'everyone' as never,
      fields: [...issue.fields, { name: 'Bad Name', remote: '', type: 'money' as never }, { name: 'key', remote: 'key', type: 'string', filterAs: 'key OR 1' }],
    }
    const problems = checkQueryLanguageTable(bad).join('\n')
    for (const want of ['“Bad Name” of issue is not a lower-case name', 'says nothing about where it is found', '“money”, which is not a kind of value', '“key” of issue is described twice', 'filters as key OR 1, which is not a field name Jira JQL accepts', "issue's primary key id is not one of its columns", 'sends no input called query', 'reads as “everyone”']) {
      expect(problems).toContain(want)
    }
  })
})

describe('ServiceNow incidents, read in place with an encoded query', () => {
  const incident: QueryLanguageTable = {
    table: 'incident', label: 'ServiceNow incidents', readsAs: 'connection', primaryKey: ['number'], filterInput: 'sysparm_query', dialect: SERVICENOW_DIALECT, scope: 'active=true', listOutput: 'result',
    list: {
      spec: {
        key: 'servicenow.source.incident', method: 'GET', baseUrl: 'https://acme.service-now.example.test', pathTemplate: '/api/now/table/incident', bodyFormat: 'none', idempotency: 'inherently_idempotent',
        itemsPath: 'result', paging: { style: 'offset_limit', pageSizeParam: 'sysparm_limit', pageSize: 2, offsetParam: 'sysparm_offset', maxPages: 5 },
      },
      request: [
        { from: 'input', source: 'sysparm_query', target: 'query:sysparm_query' },
        { from: 'fixed', source: 'number,short_description,state,assigned_to,priority,due_date,active', target: 'query:sysparm_fields' },
      ],
    },
    fields: [
      { name: 'number', remote: 'number', type: 'string', filterAs: 'number' },
      { name: 'short_description', remote: 'short_description', type: 'string' },
      { name: 'state', remote: 'state', type: 'string', filterAs: 'state' },
      { name: 'assigned_to', remote: 'assigned_to', type: 'string', filterAs: 'assigned_to' },
      { name: 'priority', remote: 'priority', type: 'string', filterAs: 'priority' },
      { name: 'due_date', remote: 'due_date', type: 'datetime', filterAs: 'due_date' },
    ],
  }

  it('one encoded query through the workspace connection, offset paging followed; a date comparison stays local', async () => {
    const replay = createReplaySend(SERVICENOW)
    const src = createQueryLanguageSource([incident], { as: 'connection', settings: {}, label: 'ServiceNow', send: replay.send, credential: async (q) => ({ ok: true as const, request: q }) })
    const where = { combinator: 'and', rules: [{ field: 'assigned_to', operator: '=', value: 'user-mere' }, { field: 'priority', operator: 'in', value: ['1', '2'] }, { field: 'due_date', operator: '<', value: '2026-12-14 00:00:00' }] }
    const r = await src.query({ table: 'incident', where })
    expect(replay.used()).toEqual(['my urgent incidents, first page', 'my urgent incidents, second page'])
    expect(r.rows.map((x) => x['number'])).toEqual(['INC0010001', 'INC0010004', 'INC0010009'])
    expect(r.residual).toEqual({ field: 'due_date', operator: '<', value: '2026-12-14 00:00:00' })
    expect(queryLanguageFilter(incident, where).filter).toBe('active=true^assigned_to=user-mere^priorityIN1,2')
  })

  it('a value that would add a clause (`^OR`) is never sent: the rule stays local and only the scope goes', () => {
    const where = { field: 'assigned_to', operator: '=', value: 'nobody^ORactive=false' }
    expect(queryLanguageFilter(incident, where)).toEqual({ filter: 'active=true', residual: where })
  })
})

describe('a mailbox (Microsoft Graph), read as the person with OData $filter', () => {
  const message: QueryLanguageTable = {
    table: 'message', label: 'Your mail', readsAs: 'person', primaryKey: ['id'], filterInput: 'filter', dialect: ODATA_DIALECT, listOutput: 'value',
    list: {
      spec: {
        key: 'graph.source.message', method: 'GET', baseUrl: 'https://graph.example.test/v1.0', pathTemplate: '/me/messages', bodyFormat: 'none', idempotency: 'inherently_idempotent',
        itemsPath: 'value', paging: { style: 'next_url_in_body', cursorPath: '["@odata.nextLink"]', maxPages: 5 },
      },
      request: [
        { from: 'fixed', source: 'id,subject,isRead,receivedDateTime,importance,from', target: 'query:$select' },
        { from: 'input', source: 'filter', target: 'query:$filter' },
        { from: 'fixed', source: '2', target: 'query:$top' },
      ],
    },
    fields: [
      { name: 'id', remote: 'id', type: 'string', filterAs: 'id' },
      { name: 'subject', remote: 'subject', type: 'string' },
      { name: 'is_read', remote: 'isRead', type: 'boolean', filterAs: 'isRead' },
      { name: 'received_at', remote: 'receivedDateTime', type: 'datetime', filterAs: 'receivedDateTime' },
      { name: 'importance', remote: 'importance', type: 'string', filterAs: 'importance' },
      { name: 'from_address', remote: 'from.emailAddress.address', type: 'string', filterAs: 'from/emailAddress/address' },
    ],
  }

  it('“unread since the first”: isRead eq false and receivedDateTime ge …, `in` written as an or-chain, nextLink followed', async () => {
    const replay = createReplaySend(GRAPH)
    const src = createQueryLanguageSource([message], { as: 'person', settings: {}, label: 'Outlook', send: replay.send, credential: async (q) => ({ ok: true as const, request: { ...q, headers: { ...q.headers, authorization: 'Bearer tok-mere' } } }) })
    const where = { combinator: 'and', rules: [{ field: 'is_read', operator: '=', value: false }, { field: 'received_at', operator: '>=', value: '2026-12-01T00:00:00Z' }, { field: 'importance', operator: 'in', value: ['high', 'normal'] }] }
    const r = await src.query({ table: 'message', where })
    expect(replay.used()).toEqual(['unread mail since the first, first page', 'unread mail since the first, second page'])
    expect(r.rows.map((x) => [x['id'], x['is_read'], x['from_address']])).toEqual([['AAMk-1', false, 'ana@example.com'], ['AAMk-2', false, 'tom@example.com'], ['AAMk-3', false, 'hr@example.com']])
    expect(r.residual).toBeUndefined()
  })
})
