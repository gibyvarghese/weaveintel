/**
 * A zero-copy source over a query-language list operation (FRAMEWORK 4.2): Jira issues by JQL, ServiceNow records by
 * encoded query, a mailbox by OData `$filter`, offered as tables schemaWeave `@schemaweave/virtual` can mount.
 *
 * WHAT THIS IS (plain language)
 * A connector pack describes, as data, one list operation per table (address, request rows, paging), the table's
 * columns (where each is found in a returned item, what kind of value it holds, the remote name a filter uses, and an
 * optional choice map), its primary key, a pushdown dialect (`dialect.ts`) and the operation input the built filter
 * goes in. This file turns that into schemaWeave's source port: `describeSchema`, `capabilities`, `query`, `get`.
 * Every read is ONE run of the generic operation runner (`runOperation`), with the reader's credential and the host's
 * door. There is no client per vendor and no second query path.
 *
 * WHAT `query` DOES
 * It writes the part of the condition the dialect can express as the filter (values as typed literals, never text) and
 * hands the rest back as `residual`. schemaWeave re-applies the WHOLE condition to every row anyway, so a pushed
 * filter can narrow the request, never the answer. The source never claims to sort or to stop at a limit: the caller
 * does both over what comes back, and a read that would need more pages than the operation's cap REFUSES rather than
 * returning a short answer (a count must be every row or none).
 *
 * WHOSE ACCOUNT READS
 * A table declares `readsAs`: `person` (a mailbox, Jira under each person's own sign-in: the outside system's own
 * permissions decide what each person sees) or `connection` (the workspace's connection). The port has no principal
 * argument, so the host supplies a READER that knows who is asking (from the request it is serving) and opens the
 * right credential. A `person` table refuses to run under anything but the person's own credential: there is no
 * fallback to a shared account. When the person has not connected their account the host's reader refuses with a
 * sentence telling them to.
 *
 * READ-ONLY. `create` and `update` refuse; changes go through the connector's tools.
 */
import type { ApplyResult } from '../credentials/apply.js'
import { runOperation } from '../runner/run.js'
import type { DeclaredOutput, OperationSpec, PersonScope, RequestMapping, ResponseMapping } from '../runner/spec.js'
import type { ChoiceMaps } from '../runner/transforms.js'
import type { Send, WireRequest } from '../types.js'
import { SOURCE_FIELD_TYPES, compileFilter, isDialectIdentifier, pushableOperators, withScope, type CompiledFilter, type DialectField, type PushdownDialect, type SourceFieldType } from './dialect.js'
import { SourceReadError, type RunnerSourcePort, type RunnerSourceQueryResult, type SourceJson } from './virtual.js'

/** Whose account a table is read with. */
export const READS_AS = ['person', 'connection'] as const
/** One of them. */
export type ReadsAs = (typeof READS_AS)[number]

/** One column of a query-language table. */
export interface QueryLanguageField extends DialectField {
  /** Where the value is in each returned item (a path, `fields.assignee.accountId`). */
  readonly remote: string
  /** Whether it may be empty (default: true, except the primary key). */
  readonly nullable?: boolean | undefined
}

/** The list operation: everything the runner needs but the response rows, which come from the columns. */
export interface QueryLanguageList {
  readonly spec: OperationSpec
  readonly request: readonly RequestMapping[]
}

/** One table, as a connector pack describes it. */
export interface QueryLanguageTable {
  /** The name schemaWeave mounts it under (the pack's source key, `issue`). */
  readonly table: string
  /** What people call it (`Jira issues`), for sentences. */
  readonly label: string
  readonly readsAs: ReadsAs
  readonly fields: readonly QueryLanguageField[]
  readonly primaryKey: readonly string[]
  readonly list: QueryLanguageList
  /** The list output's name (default `items`). */
  readonly listOutput?: string | undefined
  /** The operation input the built filter is given under (its request row sends it, `body:jql`). */
  readonly filterInput: string
  readonly dialect: PushdownDialect
  /**
   * The pack's own clause, ANDed with every filter and sent alone when nothing is pushed (Jira refuses a search with
   * no restriction at all). Pack text, never a value. Default none.
   */
  readonly scope?: string | undefined
  /** Fixed inputs every list run gets. */
  readonly fixedInput?: Readonly<Record<string, unknown>> | undefined
}

/** One reading: the same pieces a tool call gets, plus whose account they are. */
export interface QueryLanguageReading {
  /** Whose credential `credential` applies. */
  readonly as: ReadsAs
  readonly settings: Readonly<Record<string, string>>
  readonly credential: (request: WireRequest) => Promise<ApplyResult>
  readonly send: Send
  readonly choiceMaps?: ChoiceMaps | undefined
  /** The person the call acts for (fills `person` request rows), from the host's session. Never from a model. */
  readonly person?: PersonScope | undefined
  /** The connection's name, for sentences. */
  readonly label: string
  /**
   * The list operation as this reader's workspace has it (its connection's address, the workspace's own rows), when
   * the host compiles it per read. Absent: the table's own.
   */
  readonly list?: QueryLanguageList | undefined
}

/**
 * Opens a reading for one table, for whoever the host is serving right now. Throws a {@link SourceReadError} to refuse
 * (nobody is asking, the workspace has not connected the system, the person must connect their own account).
 */
export type QueryLanguageReader = (table: QueryLanguageTable) => Promise<QueryLanguageReading>

/** The runner's operation for a table's list (its response rows built from the columns). */
export function queryLanguageOperation(t: QueryLanguageTable): { readonly spec: OperationSpec; readonly request: readonly RequestMapping[]; readonly response: readonly ResponseMapping[]; readonly outputs: readonly DeclaredOutput[] } {
  const list = t.listOutput ?? 'items'
  return {
    spec: t.list.spec,
    request: t.list.request,
    response: t.fields.map((f) => ({ itemOf: list, source: f.remote, target: f.name })),
    outputs: [{ name: list }],
  }
}

/**
 * The filter a query on a table sends, and what it leaves to the caller. Pure (for tests and for a host explaining a
 * read).
 */
export function queryLanguageFilter(t: QueryLanguageTable, where: unknown): CompiledFilter {
  const compiled = compileFilter(t.dialect, t.fields, where)
  const filter = withScope(t.dialect, t.scope ?? '', compiled.filter)
  return { ...(filter === undefined ? {} : { filter }), ...(compiled.residual === undefined ? {} : { residual: compiled.residual }) }
}

/**
 * What is wrong with a table description (empty when nothing): names, the primary key, the filter input, the dialect's
 * use of the columns.
 */
export function checkQueryLanguageTable(t: QueryLanguageTable): readonly string[] {
  const out: string[] = []
  const names = new Set<string>()
  for (const f of t.fields) {
    if (!/^[a-z][a-z0-9_]{0,62}$/.test(f.name)) out.push(`The column “${f.name}” of ${t.table} is not a lower-case name.`)
    if (names.has(f.name)) out.push(`The column “${f.name}” of ${t.table} is described twice.`)
    names.add(f.name)
    if (f.remote.trim() === '') out.push(`The column “${f.name}” of ${t.table} says nothing about where it is found.`)
    if (!(SOURCE_FIELD_TYPES as readonly string[]).includes(f.type)) out.push(`The column “${f.name}” of ${t.table} holds “${String(f.type)}”, which is not a kind of value (${SOURCE_FIELD_TYPES.join(', ')}).`)
    if (f.filterAs !== undefined && f.filterAs !== '' && !isDialectIdentifier(t.dialect, f.filterAs)) out.push(`The column “${f.name}” of ${t.table} filters as ${f.filterAs}, which is not a field name ${t.dialect.label} accepts.`)
  }
  if (t.primaryKey.length === 0) out.push(`${t.table} names no primary key.`)
  for (const k of t.primaryKey) if (!names.has(k)) out.push(`${t.table}'s primary key ${k} is not one of its columns.`)
  if (!t.list.request.some((r) => r.from === 'input' && r.source === t.filterInput)) out.push(`${t.table}'s list operation sends no input called ${t.filterInput}, so its filter would go nowhere.`)
  if (!(['person', 'connection'] as readonly string[]).includes(t.readsAs)) out.push(`${t.table} reads as “${String(t.readsAs)}”; a table reads as the person or through the connection.`)
  return out
}

/**
 * Build a zero-copy source over query-language list operations.
 * @param tables The tables (one connector's sources).
 * @param reader Opens the reading for whoever the host is serving; a fixed reading for a host that has one.
 * @throws when two tables share a name.
 */
export function createQueryLanguageSource(tables: readonly QueryLanguageTable[], reader: QueryLanguageReader | QueryLanguageReading): RunnerSourcePort {
  const byName = new Map<string, QueryLanguageTable>()
  for (const t of tables) {
    if (byName.has(t.table)) throw new Error(`The table “${t.table}” is described twice.`)
    byName.set(t.table, t)
  }
  const open: QueryLanguageReader = typeof reader === 'function' ? reader : async () => reader
  const tableOf = (name: string): QueryLanguageTable => {
    const t = byName.get(name)
    if (t === undefined) throw new SourceReadError('UNKNOWN_TABLE', `There is no connected table called “${name}”.`)
    return t
  }
  const keep = (t: QueryLanguageTable, item: unknown): Record<string, SourceJson> => {
    const row: Record<string, SourceJson> = {}
    const from = (item ?? {}) as Record<string, unknown>
    for (const f of t.fields) row[f.name] = (from[f.name] ?? null) as SourceJson
    return row
  }

  async function list(t: QueryLanguageTable, where: unknown): Promise<RunnerSourceQueryResult> {
    const reading = await open(t)
    // NO QUIET FALLBACK: a table read as each person runs only under that person's own credential.
    if (t.readsAs === 'person' && reading.as !== 'person') throw new SourceReadError('NEEDS_PERSON', `${t.label} is read with each person's own ${reading.label} account, so it can't be read for the workspace as a whole.`)
    if (t.readsAs === 'connection' && reading.as !== 'connection') throw new SourceReadError('NEEDS_CONNECTION', `${t.label} is read through the workspace's ${reading.label} connection.`)
    const { filter, residual } = queryLanguageFilter(t, where)
    const input: Record<string, unknown> = { ...(t.fixedInput ?? {}) }
    if (filter !== undefined) input[t.filterInput] = filter
    const op = queryLanguageOperation(reading.list === undefined ? t : { ...t, list: reading.list })
    const r = await runOperation({
      ...op, input, settings: reading.settings, credential: reading.credential, send: reading.send, label: t.label,
      ...(reading.choiceMaps === undefined ? {} : { choiceMaps: reading.choiceMaps }), ...(reading.person === undefined ? {} : { person: reading.person }),
    })
    if (r.outcome === 'not_found') return { rows: [], ...(residual === undefined ? {} : { residual: residual as SourceJson }) }
    if (r.outcome !== 'ok') throw new SourceReadError(r.code, r.sentence)
    // A SHORT ANSWER IS NEVER AN ANSWER. More pages than the operation reads: say so, rather than count what fitted.
    if (r.truncated) throw new SourceReadError('TOO_MANY_ROWS', `${t.label} has more matching records than one read takes (${String(r.pages)} pages). Ask a narrower question.`)
    const items = r.output[t.listOutput ?? 'items']
    const rows = (Array.isArray(items) ? items : []).map((i) => keep(t, i))
    return { rows, ...(residual === undefined ? {} : { residual: residual as SourceJson }) }
  }

  return {
    async describeSchema(name) {
      const t = tableOf(name)
      return { name: t.table, fields: t.fields.map((f) => ({ name: f.name, nativeType: nativeTypeOf(f.type), nullable: f.nullable ?? !t.primaryKey.includes(f.name) })), primaryKey: t.primaryKey }
    },
    async capabilities(name) {
      const t = tableOf(name)
      const operators = pushableOperators(t.dialect, t.fields)
      // Never sort and never stop at a limit at the source: the caller does both over the whole answer.
      return { filter: operators.length > 0, sort: false, pagination: false, operators, writes: false }
    },
    async query(q) {
      return list(tableOf(q.table), q.where)
    },
    async get(name, id) {
      const t = tableOf(name)
      const key = t.primaryKey[0]
      if (key === undefined || t.primaryKey.length !== 1) return undefined
      const { rows } = await list(t, { field: key, operator: '=', value: id })
      return rows.find((row) => String(row[key]) === id)
    },
    async create(name) {
      const t = tableOf(name)
      throw new SourceReadError('READ_ONLY', `${t.label} is read in place here; records are added through its tools.`)
    },
    async update(name) {
      const t = tableOf(name)
      throw new SourceReadError('READ_ONLY', `${t.label} is read in place here; records are changed through its tools.`)
    },
  }
}

/** The native type a mount reads (schemaWeave maps these names to its field kinds). */
function nativeTypeOf(type: SourceFieldType): string {
  switch (type) {
    case 'integer': return 'integer'
    case 'number': return 'numeric'
    case 'boolean': return 'boolean'
    case 'date': return 'date'
    case 'datetime': return 'datetime'
    case 'string': return 'string'
  }
}
