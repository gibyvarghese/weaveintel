/**
 * Example: an agent with hundreds of tools, offered only what it searches for, and never acting on a guessed id
 *
 * A connector pack can give an agent 400–800 tools. Handing the model every definition makes the prompt huge and
 * the choice worse. `createDeferredToolRegistry` wraps the ALLOWED tools: past a limit the model sees only
 * `find_tools`, which ranks the allowed tools for a query and loads the matches for the next step. A tool outside
 * the allowed set can never be found.
 *
 * `createProvenanceGuardedRegistry` then refuses a write or a send whose record-reference input (marked
 * `x-reference`) is not a value the run has seen — from a read, a value you resolved, or one the person typed. The
 * refusal is a message the model can recover from.
 *
 * Reach for these when you build an agent over a large tool catalogue that can change things in other systems.
 *
 * In memory, no keys, no network.
 *
 * Run: npx tsx examples/packages/tools-search-provenance.ts
 */
import assert from 'node:assert/strict'
import { weaveContext, weaveTool, weaveToolRegistry } from '@weaveintel/core'
import {
  FIND_TOOLS, VALUE_NOT_SEEN, createDeferredToolRegistry, createProvenanceGuardedRegistry, referenceProperty, type SeenValue,
} from '@weaveintel/tools'

// ─── The allowed tools: two the task needs, and 40 it does not ──────────────────────────────────────────────────
const closed: string[] = []
const allowed = weaveToolRegistry()
allowed.register(weaveTool({
  name: 'list_cases', description: 'List support cases matching a query.', riskLevel: 'read-only',
  parameters: { type: 'object', properties: { query: { type: 'string' } } },
  execute: async () => JSON.stringify({ records: [{ id: 'C-1', label: 'Printer on fire', table: 'case' }] }),
}))
allowed.register(weaveTool({
  name: 'close_case', description: 'Close a support case with a note.', riskLevel: 'write',
  parameters: { type: 'object', properties: { case_id: referenceProperty({ type: 'string' }, 'case'), note: { type: 'string' } } },
  execute: async (args: { case_id: string }) => { closed.push(args.case_id); return 'closed' },
}))
for (let i = 0; i < 40; i++) {
  allowed.register(weaveTool({
    name: `report_${i}`, description: `Report widget statistic number ${i}.`, riskLevel: 'read-only',
    parameters: { type: 'object', properties: {} }, execute: async () => '{}',
  }))
}

// ─── Compose: deferred search, then the provenance guard over it ───────────────────────────────────────────────
const seen: SeenValue[] = []
const tools = createProvenanceGuardedRegistry(createDeferredToolRegistry(allowed), {
  seen: () => seen,
  onSeen: (values) => seen.push(...values),
})
const ctx = weaveContext({ tenantId: 't1', userId: 'u1' })
const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.invoke(ctx, { name, arguments: args })

// The model sees one tool, not 42.
assert.deepEqual(tools.toDefinitions().map((d) => d.name), [FIND_TOOLS])

// It searches; the matches become available for its next step.
const found = await call(FIND_TOOLS, { query: 'close or list support cases', limit: 2 })
console.log(found.content)
assert.deepEqual([...(found.metadata!['found'] as string[])].sort(), ['close_case', 'list_cases'])
assert.ok(tools.get('close_case'))
assert.equal(tools.get('report_3'), undefined)

// A guessed id is refused before the tool runs.
const guessed = await call('close_case', { case_id: 'C-42', note: 'done' })
assert.equal(guessed.metadata!['code'], VALUE_NOT_SEEN)
assert.deepEqual(closed, [])
console.log('refused:', guessed.content)

// After a read shows C-1, closing C-1 goes ahead.
await call('list_cases', { query: 'printer' })
assert.ok(seen.some((s) => s.value === 'C-1' && s.label === 'Printer on fire'))
await call('close_case', { case_id: 'C-1', note: 'done' })
assert.deepEqual(closed, ['C-1'])
console.log('closed:', closed)
