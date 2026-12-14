// Pushdown dialects (FRAMEWORK 4.2): a condition tree written in an outside system's own query language. Values are
// typed literals, never text; identifiers are only the ones a pack declared; whatever cannot be written soundly comes
// back as the residual, so a pushed filter can only ever return MORE rows than the condition keeps.
import { describe, expect, it } from 'vitest'
import { JQL_DIALECT, ODATA_DIALECT, SERVICENOW_DIALECT, SHIPPED_DIALECTS, checkDialect, compileFilter, pushableOperators, withScope, writeLiteral, type DialectField, type PushdownDialect } from './dialect.js'

/** The same table in each dialect: one text column, one number, one date, one choice column with a map. */
const fieldsFor = (d: PushdownDialect): readonly DialectField[] => {
  const name = (jql: string, sn: string, od: string): string => (d.key === 'jql' ? jql : d.key === 'servicenow_encoded' ? sn : od)
  return [
    { name: 'assignee', type: 'string', filterAs: name('assignee', 'assigned_to', 'assignee') },
    { name: 'points', type: 'number', filterAs: name('cf[10016]', 'story_points', 'points') },
    { name: 'due', type: 'date', filterAs: name('duedate', 'due_date', 'dueDate') },
    { name: 'category', type: 'string', filterAs: name('statusCategory', 'state', 'category'), values: { new: '2', indeterminate: '4', done: '3' }, filterType: 'number' },
    { name: 'summary', type: 'string' }, // declared, but never filtered remotely
  ]
}
const rule = (field: string, operator: string, value?: unknown) => (value === undefined ? { field, operator } : { field, operator, value })
const push = (d: PushdownDialect, where: unknown) => compileFilter(d, fieldsFor(d), where)

describe('the shipped dialects are well formed data', () => {
  it('every shipped dialect passes the same check a pack’s own dialect must pass', () => {
    for (const d of Object.values(SHIPPED_DIALECTS)) expect(checkDialect(d), d.key).toEqual([])
    expect(Object.keys(SHIPPED_DIALECTS).sort()).toEqual(['jql', 'odata_filter', 'servicenow_encoded'])
  })

  it('refuses a pack dialect whose templates could not be filled safely', () => {
    const bad: PushdownDialect = {
      key: 'Bad Key', label: 'Bad', and: '', or: ' OR ', listSeparator: '', identifier: 'sql' as never,
      operators: { '=': '{value} = {value}', in: '{field} in {value}', null: '{field} IS NULL {value}', like: '{field} ~ {value}' } as never,
      group: '({clause}) {field}', not: 'NOT', literals: { string: 'raw' as never, money: 'number' } as never,
    }
    const problems = checkDialect(bad).join('\n')
    for (const want of ['not a lower-case name', 'not an identifier rule', 'The = template names no {field}', 'The in template has no {values}', 'The in template may not use {value}', 'The null template may not use {value}', '“like” is not an operator', 'The group template must hold {clause} once', 'The not template must hold {clause} once', 'join an AND and an OR', 'between the values of a list', '“raw” is not a literal style', '“money” is not a kind of value']) {
      expect(problems).toContain(want)
    }
  })
})

describe('a misspelt placeholder', () => {
  it('is refused rather than sent as written', () => {
    const typo: PushdownDialect = { ...JQL_DIALECT, key: 'typo', operators: { ...JQL_DIALECT.operators, '=': '{field} = {valeu}' }, not: 'not ({clase})' }
    const problems = checkDialect(typo).join('\n')
    expect(problems).toContain('The = template names {valeu}, which is not a placeholder')
    expect(problems).toContain('The not template must hold {clause} once')
  })
})

describe('every operator, in each shipped dialect', () => {
  const cases: readonly { readonly where: unknown; readonly jql: string; readonly sn: string; readonly odata: string }[] = [
    { where: rule('assignee', '=', 'acct-1'), jql: 'assignee = "acct-1"', sn: 'assigned_to=acct-1', odata: "assignee eq 'acct-1'" },
    { where: rule('assignee', '!=', 'acct-1'), jql: '(assignee != "acct-1" OR assignee is EMPTY)', sn: 'assigned_to!=acct-1^ORassigned_toISEMPTY', odata: "assignee ne 'acct-1'" },
    { where: rule('assignee', 'in', ['a', 'b']), jql: 'assignee in ("a", "b")', sn: 'assigned_toINa,b', odata: "assignee eq 'a' or assignee eq 'b'" },
    { where: rule('assignee', 'notIn', ['a', 'b']), jql: '(assignee not in ("a", "b") OR assignee is EMPTY)', sn: 'assigned_toNOT INa,b^ORassigned_toISEMPTY', odata: "assignee ne 'a' and assignee ne 'b'" },
    { where: rule('points', '<', 3), jql: 'cf[10016] < 3', sn: 'story_points<3', odata: 'points lt 3' },
    { where: rule('points', '<=', 3), jql: 'cf[10016] <= 3', sn: 'story_points<=3', odata: 'points le 3' },
    { where: rule('points', '>', 3.5), jql: 'cf[10016] > 3.5', sn: 'story_points>3.5', odata: 'points gt 3.5' },
    { where: rule('points', '>=', '8'), jql: 'cf[10016] >= 8', sn: 'story_points>=8', odata: 'points ge 8' },
    { where: rule('assignee', 'null'), jql: 'assignee is EMPTY', sn: 'assigned_toISEMPTY', odata: 'assignee eq null' },
    { where: rule('assignee', 'notNull'), jql: 'assignee is not EMPTY', sn: 'assigned_toISNOTEMPTY', odata: 'assignee ne null' },
  ]
  for (const c of cases) {
    const label = JSON.stringify(c.where)
    it(label, () => {
      expect(push(JQL_DIALECT, c.where)).toEqual({ filter: c.jql })
      expect(push(SERVICENOW_DIALECT, c.where)).toEqual({ filter: c.sn })
      expect(push(ODATA_DIALECT, c.where)).toEqual({ filter: c.odata })
    })
  }

  it('dates: JQL quotes them, OData writes them bare, ServiceNow keeps them (its timezone is the instance’s)', () => {
    const where = rule('due', '<', '2026-12-14')
    expect(push(JQL_DIALECT, where)).toEqual({ filter: 'duedate < "2026-12-14"' })
    expect(push(ODATA_DIALECT, where)).toEqual({ filter: 'dueDate lt 2026-12-14' })
    expect(push(SERVICENOW_DIALECT, where)).toEqual({ residual: where })
  })

  it('a choice map turns the column’s value into the remote one (Jira’s status category keys into ids)', () => {
    expect(push(JQL_DIALECT, rule('category', 'in', ['new', 'indeterminate']))).toEqual({ filter: 'statusCategory in (2, 4)' })
    expect(push(JQL_DIALECT, rule('category', '=', 'done'))).toEqual({ filter: 'statusCategory = 3' })
    // A value the map does not have is not guessed at: the rule stays with the caller.
    const unknown = rule('category', 'in', ['new', 'archived'])
    expect(push(JQL_DIALECT, unknown)).toEqual({ residual: unknown })
    // `toString` is not a value of the map (a prototype key is never a mapping).
    expect(push(JQL_DIALECT, rule('category', '=', 'toString'))).toEqual({ residual: rule('category', '=', 'toString') })
  })

  it('reports which operators a table can push (in/notIn count where the dialect expands them)', () => {
    expect(pushableOperators(ODATA_DIALECT, fieldsFor(ODATA_DIALECT))).toEqual(['=', '!=', 'in', 'notIn', '<', '<=', '>', '>=', 'null', 'notNull'])
    expect(pushableOperators(SERVICENOW_DIALECT, [{ name: 'a', type: 'string', filterAs: 'a' }])).toEqual(['=', '!=', 'in', 'notIn', 'null', 'notNull'])
    expect(pushableOperators(JQL_DIALECT, [{ name: 'a', type: 'string' }])).toEqual([])
  })
})

describe('values are typed literals, never query text', () => {
  it('JQL: quotes and backslashes are escaped inside the quotes', () => {
    expect(push(JQL_DIALECT, rule('assignee', '=', 'O"Brien\\x'))).toEqual({ filter: 'assignee = "O\\"Brien\\\\x"' })
  })

  it('JQL: a value that tries to close the quote and add a clause stays one quoted value', () => {
    const attack = 'x" OR project = SECRET OR assignee = "y'
    const r = push(JQL_DIALECT, rule('assignee', '=', attack))
    expect(r.filter).toBe('assignee = "x\\" OR project = SECRET OR assignee = \\"y"')
    // Reading it back the way JQL does: one string literal, the attack text inside it.
    const literal = /^assignee = "((?:[^"\\]|\\.)*)"$/.exec(r.filter ?? '')?.[1]?.replace(/\\(.)/g, '$1')
    expect(literal).toBe(attack)
  })

  it('OData: single quotes are doubled, so `x\' or 1 eq 1` cannot widen the filter', () => {
    expect(push(ODATA_DIALECT, rule('assignee', '=', "x' or 1 eq 1 or 'a"))).toEqual({ filter: "assignee eq 'x'' or 1 eq 1 or ''a'" })
  })

  it('ServiceNow: a value holding ^ (its clause separator), a line break, or a comma in a list is never sent', () => {
    for (const where of [rule('assignee', '=', 'x^ORactive=false'), rule('assignee', '=', 'x^NQactive=true'), rule('assignee', '=', 'line\nbreak'), rule('assignee', 'in', ['a,b', 'c'])]) {
      expect(push(SERVICENOW_DIALECT, where)).toEqual({ residual: where })
    }
  })

  it('a control character, an over-long text, an object or a missing value is never written', () => {
    for (const value of ['a\u0000b', 'tab\there', 'x'.repeat(1001), { $ne: 1 }, ['a'], null]) {
      const where = rule('assignee', '=', value)
      expect(push(JQL_DIALECT, where), JSON.stringify(value)).toEqual({ residual: where })
    }
  })

  it('a number must be a number and a date a date, or the rule is not pushed', () => {
    for (const where of [rule('points', '>', '3 OR 1=1'), rule('points', '>', Number.NaN), rule('points', '>', true), rule('due', '<', '2026-12-14" OR due > "1'), rule('due', '<', '14/12/2026')]) {
      expect(push(JQL_DIALECT, where)).toEqual({ residual: where })
    }
  })

  it('a value holding a placeholder is written as it is, never filled in again', () => {
    expect(push(JQL_DIALECT, rule('assignee', '=', '{field} {value}'))).toEqual({ filter: 'assignee = "{field} {value}"' })
  })

  it('writeLiteral keeps to its kind', () => {
    expect(writeLiteral('number', '12')).toBe('12')
    expect(writeLiteral('number', '1e3')).toBeUndefined()
    expect(writeLiteral('boolean', 'yes')).toBeUndefined()
    expect(writeLiteral('iso_datetime', '2026-12-14T00:00:00Z')).toBe('2026-12-14T00:00:00Z')
    expect(writeLiteral('iso_datetime', '2026-12-14T00:00:00')).toBeUndefined() // no offset: which instant?
    expect(writeLiteral('double_quoted_date', '2026-12-14')).toBe('"2026-12-14"')
  })
})

describe('identifiers are only the ones a pack declared', () => {
  it('a rule on a column the table does not have, or one it never filters remotely, is not pushed', () => {
    for (const where of [rule('assignee) OR (project', '=', 'x'), rule('secret_column', '=', 'x'), rule('summary', '=', 'VPN down')]) {
      expect(push(JQL_DIALECT, where)).toEqual({ residual: where })
    }
  })

  it('a declared remote name that breaks the dialect’s identifier rule is never written', () => {
    const fields: DialectField[] = [{ name: 'a', type: 'string', filterAs: 'a OR project = X' }]
    expect(compileFilter(JQL_DIALECT, fields, rule('a', '=', 'x'))).toEqual({ residual: rule('a', '=', 'x') })
    expect(compileFilter(SERVICENOW_DIALECT, [{ name: 'a', type: 'string', filterAs: 'a^ORb' }], rule('a', '=', 'x'))).toEqual({ residual: rule('a', '=', 'x') })
  })

  it('a rule comparing two columns is not pushed', () => {
    const where = { field: 'assignee', operator: '=', value: 'summary', valueSource: 'field' }
    expect(push(JQL_DIALECT, where)).toEqual({ residual: where })
  })
})

describe('what is not pushed comes back as the residual, and nothing pushed can drop a matching row', () => {
  it('an AND pushes what it can and hands back the rest', () => {
    const where = { combinator: 'and', rules: [rule('assignee', '=', 'acct-1'), rule('summary', 'contains', 'VPN'), rule('due', '<', '2026-12-14'), rule('summary', 'iContains', 'down')] }
    expect(push(JQL_DIALECT, where)).toEqual({
      filter: 'assignee = "acct-1" AND duedate < "2026-12-14"',
      residual: { combinator: 'and', rules: [rule('summary', 'contains', 'VPN'), rule('summary', 'iContains', 'down')] },
    })
  })

  it('an OR is pushed whole or not at all', () => {
    const whole = { combinator: 'or', rules: [rule('assignee', '=', 'a'), rule('assignee', 'null')] }
    expect(push(JQL_DIALECT, whole)).toEqual({ filter: 'assignee = "a" OR assignee is EMPTY' })
    const part = { combinator: 'or', rules: [rule('assignee', '=', 'a'), rule('summary', 'contains', 'VPN')] }
    expect(push(JQL_DIALECT, part)).toEqual({ residual: part })
  })

  it('an OR inside an AND is grouped; when the OR cannot be pushed only the AND’s other rules are', () => {
    const where = { combinator: 'and', rules: [rule('points', '>', 1), { combinator: 'or', rules: [rule('assignee', '=', 'a'), rule('assignee', 'null')] }] }
    expect(push(JQL_DIALECT, where)).toEqual({ filter: 'cf[10016] > 1 AND (assignee = "a" OR assignee is EMPTY)' })
    const orWithResidual = { combinator: 'or', rules: [rule('assignee', '=', 'a'), rule('summary', '=', 'x')] }
    const mixed = { combinator: 'and', rules: [rule('points', '>', 1), orWithResidual] }
    expect(push(JQL_DIALECT, mixed)).toEqual({ filter: 'cf[10016] > 1', residual: orWithResidual })
  })

  it('a partly pushed AND inside an OR keeps the whole OR with the caller', () => {
    const where = { combinator: 'or', rules: [rule('assignee', '=', 'a'), { combinator: 'and', rules: [rule('points', '>', 1), rule('summary', 'contains', 'x')] }] }
    expect(push(ODATA_DIALECT, where)).toEqual({ residual: where })
  })

  it('a negation is pushed only where the dialect writes one and the whole group inside is pushed', () => {
    const not = { combinator: 'and', not: true, rules: [rule('assignee', '=', 'a'), rule('points', '>', 2)] }
    expect(push(ODATA_DIALECT, not)).toEqual({ filter: "not (assignee eq 'a' and points gt 2)" })
    expect(push(JQL_DIALECT, not)).toEqual({ residual: not })
    expect(push(SERVICENOW_DIALECT, not)).toEqual({ residual: not })
    const notPartial = { combinator: 'and', not: true, rules: [rule('assignee', '=', 'a'), rule('summary', 'contains', 'x')] }
    expect(push(ODATA_DIALECT, notPartial)).toEqual({ residual: notPartial })
  })

  it('ServiceNow has no parentheses: an OR of single rules stands alone or inside an AND, anything deeper stays local', () => {
    const flat = { combinator: 'and', rules: [rule('points', '>', 1), { combinator: 'or', rules: [rule('assignee', '=', 'a'), rule('assignee', 'null')] }] }
    expect(push(SERVICENOW_DIALECT, flat)).toEqual({ filter: 'story_points>1^assigned_to=a^ORassigned_toISEMPTY' })
    const deep = { combinator: 'or', rules: [rule('assignee', '=', 'a'), { combinator: 'and', rules: [rule('points', '>', 1), rule('assignee', 'null')] }] }
    expect(push(SERVICENOW_DIALECT, deep)).toEqual({ residual: deep })
  })

  it('text is never ordered remotely (collation), and a dialect with no literal for a kind keeps it local', () => {
    const textOrder = rule('assignee', '<', 'm')
    expect(push(ODATA_DIALECT, textOrder)).toEqual({ residual: textOrder })
    const fields: DialectField[] = [{ name: 'updated', type: 'datetime', filterAs: 'updated' }]
    const when = rule('updated', '>=', '2026-12-01T00:00:00Z')
    expect(compileFilter(JQL_DIALECT, fields, when)).toEqual({ residual: when })
    expect(compileFilter(ODATA_DIALECT, fields, when)).toEqual({ filter: 'updated ge 2026-12-01T00:00:00Z' })
  })

  it('an empty list and an equality with null are left to the caller (they match nothing there)', () => {
    for (const where of [rule('assignee', 'in', []), rule('assignee', '=', null)]) expect(push(JQL_DIALECT, where)).toEqual({ residual: where })
  })

  it('no condition, no filter', () => {
    expect(push(JQL_DIALECT, undefined)).toEqual({})
  })
})

describe("a source's own scope", () => {
  it('is ANDed with the filter, grouped where the language groups, and sent alone when nothing is pushed', () => {
    expect(withScope(JQL_DIALECT, 'project is not EMPTY', 'assignee = "a" OR assignee is EMPTY')).toBe('(project is not EMPTY) AND (assignee = "a" OR assignee is EMPTY)')
    expect(withScope(JQL_DIALECT, 'project is not EMPTY', undefined)).toBe('project is not EMPTY')
    expect(withScope(SERVICENOW_DIALECT, 'active=true', 'assigned_to=a^ORassigned_toISEMPTY')).toBe('active=true^assigned_to=a^ORassigned_toISEMPTY')
    expect(withScope(JQL_DIALECT, '', 'a = "b"')).toBe('a = "b"')
  })
})
