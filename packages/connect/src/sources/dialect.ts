/**
 * Pushdown dialects: how a condition tree is written in an outside system's own query language (FRAMEWORK 4.2).
 *
 * WHAT THIS IS (plain language)
 * A zero-copy table asks its source for rows with a filter. Jira takes JQL (`assignee = "x" AND duedate < "2026-12-14"`),
 * ServiceNow takes an encoded query (`assigned_to=x^active=true`), Microsoft Graph and other OData services take
 * `$filter` (`isRead eq false`). A DIALECT is a short description of one such language, as data: for each operator a
 * template, the words that join clauses, how a group and a negation are written, and how each kind of value is written
 * as a literal. A connector pack names one of the dialects shipped here or describes its own; nothing about any vendor
 * is code.
 *
 * WHAT A PACK MAY AND MAY NOT DESCRIBE
 *  - Templates and joiners are the pack's text. They are reviewed with the pack and never contain a value.
 *  - Field names are the pack's: a rule pushes only on a column the pack declared, under the remote name it declared,
 *    and that name must pass the dialect's identifier rule.
 *  - VALUES ARE NEVER QUERY TEXT. Each value is written by a literal style from a closed list in this file (quoted with
 *    its quotes escaped, a number that must be a number, a date that must be a date). A value a style cannot write
 *    safely (a line break, ServiceNow's `^`, a string too long) is not pushed: the rule stays with the caller.
 *
 * SOUNDNESS
 * schemaWeave's planner re-applies the whole condition to every row the source returns, so a pushed filter may only
 * ever return MORE rows than the condition keeps, never fewer. Three rules follow, and the shipped dialects obey them:
 *  - `!=` and `notIn` match an empty value here (null is distinct from any value). A language whose `!=` skips empty
 *    values writes `(... OR field is EMPTY)` in its template.
 *  - Ordering (`<`, `<=`, `>`, `>=`) is pushed only on numbers and dates, never on text, where the other system's
 *    collation may not be ours.
 *  - An OR or a negation is pushed only when every rule inside it is; an AND pushes the rules it can and leaves the
 *    rest (dropping a conjunct only widens the result).
 * Whatever is not pushed comes back as the residual.
 */
import { odataLiteral } from './odata.js'

/** The operators a dialect may write (schemaWeave's names). The rest of schemaWeave's operators are never pushed. */
export const DIALECT_OPERATORS = ['=', '!=', 'in', 'notIn', '<', '<=', '>', '>=', 'null', 'notNull'] as const
/** One operator. */
export type DialectOperator = (typeof DIALECT_OPERATORS)[number]

/** The kinds of value a column holds, for literals and for which operators may be pushed on it. */
export const SOURCE_FIELD_TYPES = ['string', 'number', 'integer', 'boolean', 'date', 'datetime'] as const
/** One kind of value. */
export type SourceFieldType = (typeof SOURCE_FIELD_TYPES)[number]

/**
 * How a value is written as a literal (a closed list; each is code with tests, never pack text):
 *  - `double_quoted`: `"…"`, backslash and double quote escaped (JQL text).
 *  - `single_quoted`: `'…'`, single quote doubled (OData text, `odataLiteral`).
 *  - `servicenow`: bare, as ServiceNow's encoded query writes it; a value holding `^`, a line break or (in a list) a
 *    comma is not written at all, because the encoded query has no escape for them.
 *  - `number`: a finite number, digits only.
 *  - `boolean`: `true` or `false`.
 *  - `iso_date`: a bare `2026-12-14` (OData `Edm.Date`).
 *  - `iso_datetime`: a bare date and time WITH an offset or `Z` (OData `Edm.DateTimeOffset`).
 *  - `double_quoted_date`: `"2026-12-14"` (JQL dates).
 */
export const LITERAL_STYLES = ['double_quoted', 'single_quoted', 'servicenow', 'number', 'boolean', 'iso_date', 'iso_datetime', 'double_quoted_date'] as const
/** One literal style. */
export type LiteralStyle = (typeof LITERAL_STYLES)[number]

/**
 * Which remote field names a dialect accepts (a closed list):
 *  - `jql`: a plain name, a custom field `cf[10010]`, or a quoted name `"Story Points"`.
 *  - `servicenow`: a column name, dot-walked (`assigned_to.email`).
 *  - `odata`: a property, or a path of them (`from/emailAddress/address`).
 */
export const IDENTIFIER_STYLES = ['jql', 'servicenow', 'odata'] as const
/** One identifier rule. */
export type IdentifierStyle = (typeof IDENTIFIER_STYLES)[number]

/**
 * A pushdown dialect, as a pack (or this file) describes it.
 *
 * Template placeholders: `{field}` the remote field name, `{value}` one literal, `{values}` the list's literals joined
 * by `listSeparator`, `{clause}` the text of a group or negation.
 */
export interface PushdownDialect {
  readonly key: string
  readonly label: string
  /** One template per operator it can write. An operator with none is not pushed (`in`/`notIn` see below). */
  readonly operators: Readonly<Partial<Record<DialectOperator, string>>>
  /** Joins the clauses of an AND (` AND `). */
  readonly and: string
  /** Joins the clauses of an OR (` OR `). */
  readonly or: string
  /**
   * How a nested group is written (`({clause})`). Absent: the language has no parentheses (ServiceNow), so an OR may
   * hold only single rules and may sit only inside an AND or alone.
   */
  readonly group?: string | undefined
  /** How a negated group is written (`not ({clause})`). Absent: a negation is never pushed. */
  readonly not?: string | undefined
  /** Between the literals of a list. */
  readonly listSeparator: string
  /** The literal style for each kind of value it can write. A kind with none is not pushed. */
  readonly literals: Readonly<Partial<Record<SourceFieldType, LiteralStyle>>>
  readonly identifier: IdentifierStyle
}

/**
 * Jira JQL. `!=` and `not in` skip empty values in Jira, so their templates add `OR field is EMPTY`. A negated group is
 * not pushed (how JQL's NOT treats an empty value is not documented). Date and time comparisons are not pushed: JQL
 * reads a time in the person's own timezone.
 */
export const JQL_DIALECT: PushdownDialect = {
  key: 'jql',
  label: 'Jira JQL',
  operators: {
    '=': '{field} = {value}',
    '!=': '({field} != {value} OR {field} is EMPTY)',
    in: '{field} in ({values})',
    notIn: '({field} not in ({values}) OR {field} is EMPTY)',
    '<': '{field} < {value}',
    '<=': '{field} <= {value}',
    '>': '{field} > {value}',
    '>=': '{field} >= {value}',
    null: '{field} is EMPTY',
    notNull: '{field} is not EMPTY',
  },
  and: ' AND ',
  or: ' OR ',
  group: '({clause})',
  listSeparator: ', ',
  literals: { string: 'double_quoted', number: 'number', integer: 'number', date: 'double_quoted_date' },
  identifier: 'jql',
}

/**
 * ServiceNow encoded query. It has no parentheses: `^OR` binds to the condition just before it, so an OR of single
 * rules can stand alone or inside an AND. Dates are not pushed (ServiceNow reads them in the instance's timezone).
 */
export const SERVICENOW_DIALECT: PushdownDialect = {
  key: 'servicenow_encoded',
  label: 'ServiceNow encoded query',
  operators: {
    '=': '{field}={value}',
    '!=': '{field}!={value}^OR{field}ISEMPTY',
    in: '{field}IN{values}',
    notIn: '{field}NOT IN{values}^OR{field}ISEMPTY',
    '<': '{field}<{value}',
    '<=': '{field}<={value}',
    '>': '{field}>{value}',
    '>=': '{field}>={value}',
    null: '{field}ISEMPTY',
    notNull: '{field}ISNOTEMPTY',
  },
  and: '^',
  or: '^OR',
  listSeparator: ',',
  literals: { string: 'servicenow', number: 'number', integer: 'number', boolean: 'boolean' },
  identifier: 'servicenow',
}

/**
 * OData `$filter` (Microsoft Graph and other OData v4 services). `in` and `not in` are written as `eq`/`ne` chains,
 * which every OData v4 service takes (the `in` operator is 4.01). OData compares a null as a value (`null ne 'x'` is
 * true), which is ours.
 */
export const ODATA_DIALECT: PushdownDialect = {
  key: 'odata_filter',
  label: 'OData $filter',
  operators: {
    '=': '{field} eq {value}',
    '!=': '{field} ne {value}',
    '<': '{field} lt {value}',
    '<=': '{field} le {value}',
    '>': '{field} gt {value}',
    '>=': '{field} ge {value}',
    null: '{field} eq null',
    notNull: '{field} ne null',
  },
  and: ' and ',
  or: ' or ',
  group: '({clause})',
  not: 'not ({clause})',
  listSeparator: ',',
  literals: { string: 'single_quoted', number: 'number', integer: 'number', boolean: 'boolean', date: 'iso_date', datetime: 'iso_datetime' },
  identifier: 'odata',
}

/** The dialects shipped with the library, by key (the same keys as the runner's query clause dialects). */
export const SHIPPED_DIALECTS: Readonly<Record<string, PushdownDialect>> = {
  [JQL_DIALECT.key]: JQL_DIALECT,
  [SERVICENOW_DIALECT.key]: SERVICENOW_DIALECT,
  [ODATA_DIALECT.key]: ODATA_DIALECT,
}

const IDENTIFIERS: Readonly<Record<IdentifierStyle, RegExp>> = {
  jql: /^([A-Za-z_][A-Za-z0-9_]{0,127}|cf\[\d{1,12}\]|"[^"\\\r\n]{1,127}")$/,
  servicenow: /^[A-Za-z_][A-Za-z0-9_]{0,79}(\.[A-Za-z_][A-Za-z0-9_]{0,79}){0,4}$/,
  odata: /^[A-Za-z_][A-Za-z0-9_]{0,127}(\/[A-Za-z_][A-Za-z0-9_]{0,127}){0,3}$/,
}

/** The longest text literal pushed; a longer value stays with the caller. */
export const LITERAL_MAX_LENGTH = 1000
const CONTROL = /[\u0000-\u001f\u007f]/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/
const OPERATORS_BY_TYPE: Readonly<Record<SourceFieldType, ReadonlySet<DialectOperator>>> = {
  string: new Set(['=', '!=', 'in', 'notIn', 'null', 'notNull']),
  boolean: new Set(['=', '!=', 'null', 'notNull']),
  number: new Set(DIALECT_OPERATORS),
  integer: new Set(DIALECT_OPERATORS),
  date: new Set(DIALECT_OPERATORS),
  datetime: new Set(DIALECT_OPERATORS),
}
const VALUE_PLACEHOLDER: Readonly<Record<DialectOperator, '{value}' | '{values}' | undefined>> = {
  '=': '{value}', '!=': '{value}', '<': '{value}', '<=': '{value}', '>': '{value}', '>=': '{value}', in: '{values}', notIn: '{values}', null: undefined, notNull: undefined,
}

/** Whether a remote field name passes the dialect's identifier rule. */
export function isDialectIdentifier(dialect: Pick<PushdownDialect, 'identifier'>, name: string): boolean {
  const rule = IDENTIFIERS[dialect.identifier]
  return rule !== undefined && rule.test(name)
}

/** Whether an operator may be pushed on a column of this kind at all (ordering only on numbers and dates). */
export function operatorFitsType(operator: DialectOperator, type: SourceFieldType): boolean {
  return OPERATORS_BY_TYPE[type]?.has(operator) === true
}

const count = (text: string, part: string): number => text.split(part).length - 1

/** The `{word}` placeholders a template names that no dialect fills (a typo would otherwise be sent as written). */
function unknownPlaceholders(template: string): string[] {
  return [...template.matchAll(/\{[A-Za-z_]+\}/g)].map((m) => m[0]).filter((p) => !['{field}', '{value}', '{values}', '{clause}'].includes(p))
}

/**
 * What is wrong with a dialect a pack describes (empty when nothing). Checked when a pack is read.
 * @param dialect The dialect.
 * @returns plain sentences, one per problem.
 */
export function checkDialect(dialect: PushdownDialect): readonly string[] {
  const out: string[] = []
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(dialect.key)) out.push(`The dialect key “${dialect.key}” is not a lower-case name.`)
  if (!(IDENTIFIER_STYLES as readonly string[]).includes(dialect.identifier)) out.push(`“${String(dialect.identifier)}” is not an identifier rule (${IDENTIFIER_STYLES.join(', ')}).`)
  for (const [op, template] of Object.entries(dialect.operators) as [string, string | undefined][]) {
    if (template === undefined) continue
    if (!(DIALECT_OPERATORS as readonly string[]).includes(op)) { out.push(`“${op}” is not an operator a dialect writes (${DIALECT_OPERATORS.join(', ')}).`); continue }
    const want = VALUE_PLACEHOLDER[op as DialectOperator]
    if (count(template, '{field}') < 1) out.push(`The ${op} template names no {field}.`)
    for (const p of ['{value}', '{values}', '{clause}'] as const) {
      const n = count(template, p)
      if (p === want && n < 1) out.push(`The ${op} template has no ${p}.`)
      if (p !== want && n > 0) out.push(`The ${op} template may not use ${p}.`)
    }
    if (CONTROL.test(template)) out.push(`The ${op} template holds a control character.`)
    for (const p of unknownPlaceholders(template)) out.push(`The ${op} template names ${p}, which is not a placeholder ({field}, {value}, {values}).`)
  }
  for (const [name, template] of [['group', dialect.group], ['not', dialect.not]] as const) {
    if (template === undefined) continue
    if (count(template, '{clause}') !== 1 || /\{(field|value|values)\}/.test(template) || unknownPlaceholders(template).length > 0) out.push(`The ${name} template must hold {clause} once and nothing else in braces.`)
  }
  if (dialect.and === '' || dialect.or === '') out.push('A dialect names the words that join an AND and an OR.')
  if (dialect.listSeparator === '') out.push('A dialect names what goes between the values of a list.')
  for (const [type, style] of Object.entries(dialect.literals) as [string, string | undefined][]) {
    if (style === undefined) continue
    if (!(SOURCE_FIELD_TYPES as readonly string[]).includes(type)) out.push(`“${type}” is not a kind of value (${SOURCE_FIELD_TYPES.join(', ')}).`)
    if (!(LITERAL_STYLES as readonly string[]).includes(style)) out.push(`“${style}” is not a literal style (${LITERAL_STYLES.join(', ')}).`)
  }
  return out
}

/**
 * Write one value as a literal in a style, or undefined when it cannot be written safely as that kind of value (the
 * rule is then left to the caller, never sent as text).
 * @param style The literal style.
 * @param value The value.
 * @param inList Whether it is one value of a list (ServiceNow lists are comma-separated, so a comma cannot be written).
 */
export function writeLiteral(style: LiteralStyle, value: unknown, inList = false): string | undefined {
  switch (style) {
    case 'double_quoted': {
      const s = textOf(value)
      return s === undefined ? undefined : `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
    }
    case 'single_quoted': {
      const s = textOf(value)
      return s === undefined ? undefined : odataLiteral(s, 'string')
    }
    case 'servicenow': {
      const s = textOf(value)
      if (s === undefined || s.includes('^') || (inList && s.includes(','))) return undefined
      return s
    }
    case 'number': {
      if (typeof value !== 'number' && typeof value !== 'string') return undefined
      try { return odataLiteral(value, 'number') } catch { return undefined }
    }
    case 'boolean':
      return value === true || value === 'true' ? 'true' : value === false || value === 'false' ? 'false' : undefined
    case 'iso_date':
      return typeof value === 'string' && DATE.test(value) ? value : undefined
    case 'iso_datetime':
      return typeof value === 'string' && DATETIME.test(value) ? value : undefined
    case 'double_quoted_date':
      return typeof value === 'string' && DATE.test(value) ? `"${value}"` : undefined
  }
}

/** A text value fit to be a literal: a string, number or boolean, no control characters, not too long. */
function textOf(value: unknown): string | undefined {
  const s = typeof value === 'string' ? value : typeof value === 'number' && Number.isFinite(value) ? String(value) : typeof value === 'boolean' ? String(value) : undefined
  if (s === undefined || s.length > LITERAL_MAX_LENGTH || CONTROL.test(s)) return undefined
  return s
}

/** One column as the compiler sees it. */
export interface DialectField {
  /** The column's name (what conditions say). */
  readonly name: string
  readonly type: SourceFieldType
  /** The remote field name rules on this column are written with. Absent: never pushed. */
  readonly filterAs?: string | undefined
  /**
   * A choice map for pushing: the column's value → the value the remote filter takes (Jira's status category key
   * `new` → its id `2`). A value the map lacks is not pushed.
   */
  readonly values?: Readonly<Record<string, string>> | undefined
  /** The kind of the remote filter value, when it differs from the column's (a mapped id that is a number). */
  readonly filterType?: SourceFieldType | undefined
}

/** A condition leaf or group (schemaWeave's condition tree, as JSON). */
export type DialectCondition =
  | { readonly field: string; readonly operator: string; readonly value?: unknown; readonly valueSource?: string | undefined }
  | { readonly combinator: 'and' | 'or'; readonly not?: boolean | undefined; readonly rules: readonly DialectCondition[] }

/** What the compiler made of a condition. */
export interface CompiledFilter {
  /** The filter text to send, or undefined when nothing could be pushed. */
  readonly filter?: string | undefined
  /** The part of the condition the filter does NOT apply (undefined when the filter is the whole condition). */
  readonly residual?: DialectCondition | undefined
}

/** A compiled node: its text, what it is (for parentheses), whether it is the whole node, and its residual. */
interface Part {
  readonly text: string
  readonly kind: 'leaf' | 'and' | 'or' | 'not'
  /** An OR whose clauses are all single rules (what a language without parentheses can still write). */
  readonly flat: boolean
  readonly complete: boolean
  readonly residual?: DialectCondition | undefined
}

const isGroup = (n: DialectCondition): n is Extract<DialectCondition, { combinator: string }> => typeof (n as { combinator?: unknown }).combinator === 'string'
const isScalar = (v: unknown): boolean => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean'

/** Fill a template in ONE pass, so nothing a value holds is ever read as a placeholder. */
function fill(template: string, parts: Readonly<Record<string, string>>): string {
  return template.replace(/\{(field|value|values|clause)\}/g, (whole, name: string) => parts[name] ?? whole)
}

function andOf(rules: readonly DialectCondition[]): DialectCondition | undefined {
  return rules.length === 0 ? undefined : rules.length === 1 ? rules[0] : { combinator: 'and', rules }
}

/**
 * Compile a condition into a dialect's filter text: the part that can be pushed, and the rest as the residual.
 * Pure. Never throws on a value: a value that cannot be written is simply not pushed.
 * @param dialect The dialect.
 * @param fields The columns, with the remote names rules may be written on.
 * @param where The condition (schemaWeave's tree), or undefined.
 */
export function compileFilter(dialect: PushdownDialect, fields: readonly DialectField[], where: unknown): CompiledFilter {
  if (where === undefined || where === null) return {}
  const byName = new Map(fields.map((f) => [f.name, f]))
  const part = compileNode(dialect, byName, where as DialectCondition)
  if (part === undefined) return { residual: where as DialectCondition }
  return { filter: part.text, ...(part.complete ? {} : { residual: part.residual ?? (where as DialectCondition) }) }
}

/**
 * AND a fixed clause of the pack's (a source's scope) with a compiled filter, in the dialect's words.
 * @param dialect The dialect.
 * @param scope The pack's own clause ('' for none). It is pack text, reviewed with the pack, never a value.
 * @param filter The compiled filter (may be undefined).
 */
export function withScope(dialect: PushdownDialect, scope: string, filter: string | undefined): string | undefined {
  if (scope.trim() === '') return filter
  if (filter === undefined) return scope
  // The scope is ANDed with the whole filter: grouped where the language can group; ServiceNow's `^` and `^OR` already
  // bind as AND-of-OR, so its filter is appended as it is.
  const wrap = (s: string): string => (dialect.group === undefined ? s : fill(dialect.group, { clause: s }))
  return `${wrap(scope)}${dialect.and}${wrap(filter)}`
}

function compileNode(dialect: PushdownDialect, fields: ReadonlyMap<string, DialectField>, node: DialectCondition): Part | undefined {
  if (!isGroup(node)) {
    const text = compileLeaf(dialect, fields, node)
    return text === undefined ? undefined : { text: text.text, kind: text.kind, flat: text.kind === 'or', complete: true }
  }
  const children = node.rules.map((r) => ({ rule: r, part: compileNode(dialect, fields, r) }))
  if (node.not === true) {
    // A negation: only when the language writes one and the whole group inside is pushed.
    if (dialect.not === undefined) return undefined
    const inner = compileNode(dialect, fields, { combinator: node.combinator, rules: node.rules })
    if (inner === undefined || !inner.complete) return undefined
    return { text: fill(dialect.not, { clause: inner.text }), kind: 'not', flat: false, complete: true }
  }
  if (node.combinator === 'or') {
    // An OR: every clause, whole, or nothing (leaving a branch out would narrow the result).
    if (children.length === 0 || children.some((c) => c.part === undefined || !c.part.complete)) return undefined
    const texts: string[] = []
    for (const c of children) {
      const p = c.part!
      if (p.kind === 'or') { if (dialect.group === undefined && !p.flat) return undefined; texts.push(p.text); continue }
      if (p.kind === 'leaf') { texts.push(p.text); continue }
      if (dialect.group === undefined) return undefined
      texts.push(fill(dialect.group, { clause: p.text }))
    }
    const flat = children.every((c) => c.part!.kind === 'leaf' || (c.part!.kind === 'or' && c.part!.flat))
    return { text: texts.length === 1 ? texts[0]! : texts.join(dialect.or), kind: texts.length === 1 ? children[0]!.part!.kind : 'or', flat, complete: true }
  }
  // An AND: the clauses it can write; the rest is the residual.
  const pushed: { readonly text: string; readonly kind: Part['kind']; readonly flat: boolean }[] = []
  const left: DialectCondition[] = []
  for (const c of children) {
    const p = c.part
    if (p === undefined) { left.push(c.rule); continue }
    let one: { readonly text: string; readonly kind: Part['kind']; readonly flat: boolean } | undefined
    if (p.kind === 'leaf' || p.kind === 'and' || p.kind === 'not') one = { text: p.text, kind: p.kind, flat: false }
    else if (dialect.group !== undefined) one = { text: fill(dialect.group, { clause: p.text }), kind: 'leaf', flat: false }
    else if (p.flat) one = { text: p.text, kind: 'or', flat: true }
    if (one === undefined) { left.push(c.rule); continue }
    pushed.push(one)
    if (!p.complete) left.push(p.residual ?? c.rule)
  }
  if (pushed.length === 0) return undefined
  const residual = andOf(left)
  const only = pushed.length === 1 ? pushed[0]! : undefined
  return { text: pushed.map((x) => x.text).join(dialect.and), kind: only?.kind ?? 'and', flat: only?.flat ?? false, complete: residual === undefined, ...(residual === undefined ? {} : { residual }) }
}

/** One rule to its text, or undefined when it cannot be pushed. */
function compileLeaf(dialect: PushdownDialect, fields: ReadonlyMap<string, DialectField>, rule: Extract<DialectCondition, { field: string }>): { readonly text: string; readonly kind: 'leaf' | 'or' | 'and' } | undefined {
  if (rule.valueSource !== undefined && rule.valueSource !== 'value') return undefined
  const field = fields.get(rule.field)
  if (field === undefined || field.filterAs === undefined || field.filterAs === '' || !isDialectIdentifier(dialect, field.filterAs)) return undefined
  if (!(DIALECT_OPERATORS as readonly string[]).includes(rule.operator)) return undefined
  const op = rule.operator as DialectOperator
  if (!operatorFitsType(op, field.type)) return undefined
  const name = field.filterAs
  if (op === 'null' || op === 'notNull') {
    const template = dialect.operators[op]
    return template === undefined ? undefined : { text: fill(template, { field: name }), kind: 'leaf' }
  }
  const style = dialect.literals[field.filterType ?? field.type]
  if (style === undefined) return undefined
  const literal = (v: unknown, inList: boolean): string | undefined => {
    if (!isScalar(v)) return undefined
    let remote: unknown = v
    if (field.values !== undefined) {
      remote = Object.prototype.hasOwnProperty.call(field.values, String(v)) ? field.values[String(v)] : undefined
      if (remote === undefined) return undefined
    }
    return writeLiteral(style, remote, inList)
  }
  if (op === 'in' || op === 'notIn') {
    if (!Array.isArray(rule.value) || rule.value.length === 0) return undefined
    const values: string[] = []
    for (const v of rule.value) { const l = literal(v, true); if (l === undefined) return undefined; values.push(l) }
    const template = dialect.operators[op]
    if (template !== undefined) return { text: fill(template, { field: name, values: values.join(dialect.listSeparator) }), kind: 'leaf' }
    // No list template: `in` is an OR of `=`, `notIn` an AND of `!=` (both sound: the same rows).
    const each = dialect.operators[op === 'in' ? '=' : '!=']
    if (each === undefined) return undefined
    const clauses = values.map((value) => fill(each, { field: name, value }))
    if (clauses.length === 1) return { text: clauses[0]!, kind: 'leaf' }
    if (op === 'in') return { text: clauses.join(dialect.or), kind: 'or' }
    return { text: clauses.join(dialect.and), kind: 'and' }
  }
  const template = dialect.operators[op]
  if (template === undefined) return undefined
  const value = literal(rule.value, false)
  return value === undefined ? undefined : { text: fill(template, { field: name, value }), kind: 'leaf' }
}

/**
 * The schemaWeave operators a table can push on at least one of its columns (for `capabilities().operators`).
 * @param dialect The dialect.
 * @param fields The columns.
 */
export function pushableOperators(dialect: PushdownDialect, fields: readonly DialectField[]): readonly DialectOperator[] {
  const out = new Set<DialectOperator>()
  for (const f of fields) {
    if (f.filterAs === undefined || f.filterAs === '' || !isDialectIdentifier(dialect, f.filterAs)) continue
    const hasLiteral = dialect.literals[f.filterType ?? f.type] !== undefined
    for (const op of DIALECT_OPERATORS) {
      if (!operatorFitsType(op, f.type)) continue
      if (op === 'null' || op === 'notNull') { if (dialect.operators[op] !== undefined) out.add(op); continue }
      if (!hasLiteral) continue
      const direct = dialect.operators[op] !== undefined
      const expanded = (op === 'in' && dialect.operators['='] !== undefined) || (op === 'notIn' && dialect.operators['!='] !== undefined)
      if (direct || expanded) out.add(op)
    }
  }
  return DIALECT_OPERATORS.filter((op) => out.has(op))
}

