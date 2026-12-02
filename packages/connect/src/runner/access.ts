/**
 * Access definitions: what ONE person may see and do when a call goes out under the connection's own account.
 *
 * WHY IN CODE
 * Under the shared account the other application answers for the account, not for the person. An access definition
 * (rows, never written by a model) narrows every call to the person:
 *  - `read`: a filter template joined with AND to the request's own query (the agent decides what to look for; the
 *    definition decides what the person may see). Its values come from the host's {@link PersonScope}, written with the
 *    query language's own escaping, so a group name or id can never change the query's shape;
 *  - `results`: a check on every answer item, in code, before anything is shown. Items that fail are dropped with no
 *    count or hint;
 *  - `submit`: values code sets on a write ("requested for = this person"), replacing whatever the input said.
 *
 * A template value is a literal, or exactly ONE placeholder (`{mappedId}`, `{mappedGroups}`, `{email}`, `{roles}`,
 * `{groups}`, `{personId}`, `{attributes.x}`): no string interpolation. A condition whose placeholder is empty cannot
 * match, so its group is left out; when every group is left out the request is refused rather than sent unfiltered.
 */
import type { ConnectRefusal, Json } from '../types.js'
import { refusal } from '../types.js'
import { getAt } from './paths.js'
import { writeClause } from './query.js'
import { QUERY_DIALECTS, type PersonScope, type QueryDialect, type RequestMapping } from './spec.js'

/** One condition of a filter template: a fixed field and operator, and a literal or one placeholder. */
export interface AccessCondition {
  readonly field: string
  readonly operator: string
  readonly value?: string | number | boolean | undefined
}

/** One condition of a result check, on a field (a path) of each answer item. */
export interface ResultCondition {
  readonly field: string
  /** `eq` / `ne`: equal (or not) to the value (or to any of a list value); `in`: same as `eq`; `contains`: the item's list holds the value (or any of it). */
  readonly operator: 'eq' | 'ne' | 'in' | 'contains'
  readonly value: string | number | boolean
}

/** What one person may see and do through one tool or table, under the shared account. Data, kept as rows. */
export interface AccessDefinition {
  /** The tool key or table it belongs to (for the host's lookup and the audit). */
  readonly key: string
  /**
   * The read filter. `target` is the query parameter or body field (`query:x`, `body:a.b`) the operation's own clause
   * rows write; `anyOf` groups are OR-ed, the conditions inside a group AND-ed, and the whole joined to the request's
   * own conditions with AND.
   */
  readonly read?: { readonly target: string; readonly language: string; readonly anyOf: readonly (readonly AccessCondition[])[] } | undefined
  /** The result check. `output` names a list output (each item is checked) or `$` (the whole top-level answer). */
  readonly results?: { readonly output: string; readonly anyOf: readonly (readonly ResultCondition[])[] } | undefined
  /** Values code sets on a submit: each target gets the placeholder's value (for example `body:requested_for` ← `{mappedId}`). */
  readonly submit?: readonly { readonly target: string; readonly value: string }[] | undefined
}

/**
 * A query language a filter is written in: one escaped condition, and how the request's own conditions are joined
 * with the access groups. Built in for each of the runner's {@link QUERY_DIALECTS}; a host may add its own.
 */
export interface FilterLanguage {
  readonly name: string
  clause(field: string, operator: string, value: unknown): { readonly ok: true; readonly text: string } | ConnectRefusal
  /**
   * Whether a value of the request's OWN clause rows may be joined with an access filter in this language. A language
   * whose escaping can't be relied on refuses values that carry its syntax instead of escaping them.
   */
  acceptsOwnValue?(value: unknown): boolean
  /** `own` AND (any of `anyOf`, each an AND of conditions), then the orderings. `anyOf` is never empty. */
  combine(own: readonly string[], anyOf: readonly (readonly string[])[], orders: readonly string[]): string
}

/** An access filter rendered for one person, ready for the request builder. */
export interface AccessFilter {
  readonly target: string
  readonly language: FilterLanguage
  readonly anyOf: readonly (readonly string[])[]
}

/** The result check bound to one person's values. */
export interface BoundResultCheck {
  readonly output: string
  readonly anyOf: readonly (readonly { readonly field: string; readonly operator: ResultCondition['operator']; readonly values: readonly string[] }[])[]
}

/** An access definition applied to one person: the filter, the code-set submit rows, the result check. */
export interface AppliedAccess {
  readonly key: string
  readonly filter?: AccessFilter | undefined
  readonly sets: readonly RequestMapping[]
  readonly results?: BoundResultCheck | undefined
}

/**
 * The encoded-query dialect separates conditions with `^` and has no escape the library relies on, so values that
 * carry its syntax are REFUSED rather than escaped: a person's value (an opaque id or group id) may not hold `^`, `,`,
 * `@`, `=` or a control character; the request's own values joined with a filter may not hold `^` or a control
 * character (commas in list values are refused by the clause writer).
 */
const ENCODED_PERSON_UNSAFE = /[\^,@=\x00-\x1f\x7f]/
const ENCODED_OWN_UNSAFE = /[\^\x00-\x1f\x7f]/
const scalars = (v: unknown): unknown[] => (Array.isArray(v) ? v : [v])
const unsafeIn = (v: unknown, re: RegExp): boolean => scalars(v).some((x) => typeof x === 'string' && re.test(x))

const wrap = (parts: readonly string[], joiner: string): string => (parts.length === 1 ? parts[0]! : `(${parts.join(joiner)})`)

function dialectLanguage(dialect: QueryDialect): FilterLanguage {
  return {
    name: dialect,
    clause(field, operator, value) {
      if (dialect === 'servicenow_encoded' && unsafeIn(value, ENCODED_PERSON_UNSAFE)) return refusal('UNSAFE_FILTER_VALUE', 'A value for your access filter contains query characters, so nothing was sent.')
      const w = writeClause({ dialect, field, operator }, value)
      if (!w.ok) return w
      if (w.order === true) return refusal('BAD_ACCESS_DEFINITION', 'An access filter can’t be an ordering.')
      return { ok: true, text: w.text }
    },
    ...(dialect === 'servicenow_encoded' ? { acceptsOwnValue: (value: unknown) => !unsafeIn(value, ENCODED_OWN_UNSAFE) } : {}),
    combine(own, anyOf, orders) {
      switch (dialect) {
        case 'servicenow_encoded': {
          // `^OR` binds to the condition before it, so single-condition groups read `own AND (a OR b)`. Groups of
          // several conditions are distributed over new queries (`^NQ`), each carrying the request's own conditions.
          const tail = orders.length > 0 ? `^${orders.join('^')}` : ''
          if (anyOf.every((g) => g.length === 1)) return `${[...own, anyOf.map((g) => g[0]!).join('^OR')].join('^')}${tail}`
          return `${anyOf.map((g) => [...own, ...g].join('^')).join('^NQ')}${tail}`
        }
        case 'jql': {
          const access = anyOf.length === 1 ? wrap(anyOf[0]!, ' AND ') : `(${anyOf.map((g) => wrap(g, ' AND ')).join(' OR ')})`
          const where = [...own, access].join(' AND ')
          return `${where}${orders.length > 0 ? ` ORDER BY ${orders.join(', ')}` : ''}`
        }
        case 'odata_filter': {
          const access = anyOf.length === 1 ? wrap(anyOf[0]!, ' and ') : `(${anyOf.map((g) => wrap(g, ' and ')).join(' or ')})`
          return [...own.map((c) => `(${c})`), access].join(' and ')
        }
      }
    },
  }
}

/** The built-in filter languages, one per query dialect. */
export const FILTER_LANGUAGES: Readonly<Record<string, FilterLanguage>> = Object.fromEntries(QUERY_DIALECTS.map((d) => [d, dialectLanguage(d)]))

const PLACEHOLDER = /^\{([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z0-9_-]+)?)\}$/

/** The placeholder a template value names, or undefined for a literal. */
export function placeholderOf(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return PLACEHOLDER.exec(value)?.[1]
}

/** A person's value for a placeholder name (`mappedId`, `mappedGroups`, `attributes.x`…), as the host gave it. */
export function personValue(scope: PersonScope, name: string): string | readonly string[] | undefined {
  if (name.startsWith('attributes.')) return scope.attributes?.[name.slice('attributes.'.length)]
  const v = (scope as unknown as Record<string, unknown>)[name]
  if (typeof v === 'string') return v
  if (Array.isArray(v) && v.every((x) => typeof x === 'string')) return v as readonly string[]
  return undefined
}

const emptyValue = (v: unknown): boolean => v === undefined || v === '' || (Array.isArray(v) && v.length === 0)

function resolveValue(value: AccessCondition['value'], scope: PersonScope): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  const name = placeholderOf(value)
  if (name === undefined) {
    if (typeof value === 'string' && /[{}]/.test(value)) return { ok: false }
    return { ok: true, value }
  }
  const v = personValue(scope, name)
  return emptyValue(v) ? { ok: false } : { ok: true, value: v }
}

/** Whether an access definition is well formed (checked when it is read, and again when it is applied). */
export function checkAccessDefinition(def: AccessDefinition, languages: Readonly<Record<string, FilterLanguage>> = FILTER_LANGUAGES): string | undefined {
  if (def.read === undefined && def.results === undefined && (def.submit ?? []).length === 0) return `The access definition ${def.key} narrows nothing.`
  if (def.read !== undefined) {
    if (!/^(query|body):[A-Za-z0-9_.$\-]+$/.test(def.read.target)) return `The access definition ${def.key} filters “${def.read.target}”, which is not a query parameter or body field.`
    if (languages[def.read.language] === undefined) return `The access definition ${def.key} names the query language “${def.read.language}”, which is not known.`
    if (def.read.anyOf.length === 0 || def.read.anyOf.some((g) => g.length === 0)) return `The access definition ${def.key} has an empty filter group.`
    for (const g of def.read.anyOf) for (const c of g) {
      if (typeof c.value === 'string' && placeholderOf(c.value) === undefined && /[{}]/.test(c.value)) return `The access definition ${def.key} has a value “${c.value}” that is neither a literal nor one placeholder.`
    }
  }
  if (def.results !== undefined && (def.results.anyOf.length === 0 || def.results.anyOf.some((g) => g.length === 0))) return `The access definition ${def.key} has an empty result check.`
  for (const set of def.submit ?? []) {
    if (placeholderOf(set.value) === undefined) return `The access definition ${def.key} sets “${set.target}” from “${set.value}”, which is not a person placeholder.`
    if (!/^(body|query|header|path):/.test(set.target)) return `The access definition ${def.key} sets “${set.target}”, which is not a part of a request.`
  }
  return undefined
}

const NO_ACCESS = (): ConnectRefusal => refusal('NO_ACCESS', 'There is nothing here you have access to.')

/**
 * Apply an access definition to one person: render the read filter with the language's escaping, turn the submit
 * values into code-set rows, and bind the result check. The answer goes on `RunInput.access`.
 * @param def The definition (rows).
 * @param scope The person, from the host (never from model input).
 * @param options Extra filter languages a host adds.
 */
export function applyAccessDefinition(def: AccessDefinition, scope: PersonScope, options: { readonly languages?: Readonly<Record<string, FilterLanguage>> | undefined } = {}): { readonly ok: true; readonly access: AppliedAccess } | ConnectRefusal {
  const languages = { ...FILTER_LANGUAGES, ...(options.languages ?? {}) }
  const bad = checkAccessDefinition(def, languages)
  if (bad !== undefined) return refusal('BAD_ACCESS_DEFINITION', bad)
  let filter: AccessFilter | undefined
  if (def.read !== undefined) {
    const language = languages[def.read.language]!
    const anyOf: string[][] = []
    for (const group of def.read.anyOf) {
      const texts: string[] = []
      let possible = true
      for (const c of group) {
        const v = resolveValue(c.value, scope)
        if (!v.ok) { possible = false; break }
        const w = language.clause(c.field, c.operator, v.value)
        if (!w.ok) return w
        texts.push(w.text)
      }
      if (possible) anyOf.push(texts)
    }
    if (anyOf.length === 0) return NO_ACCESS()
    filter = { target: def.read.target, language, anyOf }
  }
  const sets: RequestMapping[] = (def.submit ?? []).map((s) => ({ from: 'person', source: placeholderOf(s.value)!, target: s.target, required: true }))
  let results: BoundResultCheck | undefined
  if (def.results !== undefined) {
    const anyOf: { field: string; operator: ResultCondition['operator']; values: string[] }[][] = []
    for (const group of def.results.anyOf) {
      const conds: { field: string; operator: ResultCondition['operator']; values: string[] }[] = []
      let possible = true
      for (const c of group) {
        const v = resolveValue(c.value, scope)
        if (!v.ok) { possible = false; break }
        conds.push({ field: c.field, operator: c.operator, values: (Array.isArray(v.value) ? v.value : [v.value]).map(String) })
      }
      if (possible) anyOf.push(conds)
    }
    if (anyOf.length === 0) return NO_ACCESS()
    results = { output: def.results.output, anyOf }
  }
  return { ok: true, access: { key: def.key, ...(filter === undefined ? {} : { filter }), sets, ...(results === undefined ? {} : { results }) } }
}

const textOf = (v: unknown): string[] => {
  if (v === undefined || v === null) return []
  if (Array.isArray(v)) return v.flatMap(textOf)
  if (typeof v === 'object') return []
  return [String(v)]
}

/** Whether one answer item passes a bound result check. */
export function passesResultCheck(item: unknown, check: BoundResultCheck): boolean {
  return check.anyOf.some((group) => group.every((c) => {
    const have = textOf(getAt(item, c.field))
    switch (c.operator) {
      case 'eq':
      case 'in':
      case 'contains': return have.some((h) => c.values.includes(h))
      case 'ne': return have.length > 0 && have.every((h) => !c.values.includes(h))
    }
  }))
}

/**
 * Narrow an answer's outputs by a bound result check: a list output keeps only items that pass; `$` keeps the whole
 * answer only when it passes. Nothing records how much was removed.
 * @returns the narrowed outputs, or `hidden` when a single record did not pass.
 */
export function narrowOutputs(output: Readonly<Record<string, Json>>, check: BoundResultCheck): { readonly hidden: boolean; readonly output: Readonly<Record<string, Json>> } {
  if (check.output === '$') return passesResultCheck(output, check) ? { hidden: false, output } : { hidden: true, output: {} }
  const list = output[check.output]
  // The checked list is not in the answer: the definition does not fit this tool, so nothing is shown.
  if (!Array.isArray(list)) return { hidden: true, output: {} }
  return { hidden: false, output: { ...output, [check.output]: list.filter((item) => passesResultCheck(item, check)) } }
}
