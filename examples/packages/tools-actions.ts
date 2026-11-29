/**
 * Example: governed actions as model tools and as an MCP manifest (@weaveintel/tools/actions)
 *
 * ─── What this shows ────────────────────────────────────────────────────────
 * A platform keeps a catalogue of governed actions (create a record, delete one, send a notice), each with a JSON
 * Schema and governance labels (risk tier, approval policy, a hint for models). It runs every action through one path
 * (its dispatch "spine") that checks who is asking. This example builds, from that one catalogue:
 *
 *   1. In-app assistant tools: `actionTools(entries, { dispatch, rows })`. A catalogue row of kind `action`
 *      (configuration as data) can rename a tool, rewrite its description, pin a version range or switch it off.
 *      Tool names are provider-safe (`sw.records.update` → `sw_records_update`): no dots, which Anthropic refuses.
 *   2. The MCP door: `buildActionManifest(entries, { dispatch, scopes })`. Each risk tier names the OAuth scopes a
 *      token must carry; a row can only ADD scopes; `neverExpose` keeps person-only actions off the door. The result
 *      plugs into `weaveMcpEndpoint`, which lists a tool only to a token with its scopes.
 *
 * The adapter never widens what the caller may do: the action and version are fixed per tool, and each call reaches
 * `dispatch` with the caller's own context. The fake spine below allows edits only to the record's owner, and the
 * tool cannot get around that, whatever the model puts in the arguments.
 *
 * ─── When to reach for it ───────────────────────────────────────────────────
 * When the same capabilities should be reachable from an assistant, from buttons and from outside assistants over
 * MCP, and you want each one described once, in your action catalogue, instead of hand-writing a tool per surface.
 *
 * Run: npx tsx examples/packages/tools-actions.ts
 */
import assert from 'node:assert/strict'
import { weaveContext } from '@weaveintel/core'
import { weaveMcpEndpoint } from '@weaveintel/mcp-server'
import {
  ACTION_TOOL_KIND,
  actionToolName,
  actionTools,
  buildActionManifest,
  isProviderSafeToolName,
  type ActionCatalogEntryLike,
  type ActionDispatch,
  type ActionToolRow,
} from '@weaveintel/tools/actions'

// ── The catalogue (in a real host: the action catalogue's entries, a descriptor joined with its overlay) ──
const catalogue: ActionCatalogEntryLike[] = [
  {
    descriptor: {
      name: 'sw.records.find', version: '2.0.0',
      inputSchema: { type: 'object', properties: { table: { type: 'string' } }, required: ['table'] },
    },
    overlay: { riskTier: 'read', idempotencyClass: 'idempotent', llmHint: 'Find records the caller may read in one table.' },
  },
  {
    descriptor: {
      name: 'sw.records.update', version: '1.4.0',
      inputSchema: { type: 'object', properties: { id: { type: 'string' }, values: { type: 'object' } }, required: ['id', 'values'] },
      outputSchema: { type: 'object', properties: { id: { type: 'string' } } },
    },
    overlay: { riskTier: 'write', idempotencyClass: 'keyed', llmHint: 'Change field values on one record.', ui: { label: 'Update record' } },
  },
  {
    descriptor: { name: 'sw.records.delete', version: '1.0.0', inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    overlay: { riskTier: 'destructive', idempotencyClass: 'keyed', hitlPolicyRef: 'two-people', llmHint: 'Delete one record.' },
  },
  {
    descriptor: { name: 'app.credential.secret.set', version: '1.0.0' },
    overlay: { riskTier: 'write', llmHint: 'Store a secret for a connection.' },
  },
]

// ── The host's dispatch path (a stand-in for the real spine): it decides, as the caller ──
const owners: Record<string, string> = { r1: 'ana', r2: 'ben' }
const ran: string[] = []
const dispatch: ActionDispatch = async (call) => {
  const who = call.ctx.userId // the caller comes from the context the host verified, never from call.params
  if (call.action === 'sw.records.update') {
    const id = String(call.params['id'])
    if (owners[id] !== who) return { ok: false, code: 'FORBIDDEN', message: `Only ${owners[id]} may edit ${id}.` }
    ran.push(`${who} updated ${id} via ${call.surface}`)
    return { ok: true, result: { id } }
  }
  if (call.action === 'sw.records.delete') return { ok: true, status: 'held', result: { approval: 'ap-1' } }
  return { ok: true, result: [{ id: 'r1' }, { id: 'r2' }] }
}

// ── 1. In-app assistant tools, adjusted by catalogue rows ──
const rows: ActionToolRow[] = [
  { kind: ACTION_TOOL_KIND, action: 'sw.records.update', description: 'Edit fields on one record you own.' },
  { kind: ACTION_TOOL_KIND, action: 'app.credential.secret.set', enabled: false }, // a person runs this one
]
const { tools, skipped } = actionTools(catalogue, { dispatch, rows })
assert.deepEqual(tools.map((t) => t.schema.name), ['sw_records_delete', 'sw_records_find', 'sw_records_update'])
assert.ok(tools.every((t) => isProviderSafeToolName(t.schema.name)))
assert.equal(actionToolName('sw.records.update'), 'sw_records_update')
assert.deepEqual(skipped, [{ action: 'app.credential.secret.set', reason: 'the row switches the tool off' }])
const update = tools.find((t) => t.schema.name === 'sw_records_update')!
assert.equal(update.schema.description, 'Edit fields on one record you own.')
assert.equal(update.schema.riskLevel, 'write')

const ana = weaveContext({ tenantId: 'acme', userId: 'ana' })
const ok = await update.invoke(ana, { name: 'sw_records_update', arguments: { id: 'r1', values: { state: 'closed' } } })
assert.equal(ok.isError, undefined)
// Claiming to be someone else in the arguments changes nothing: the spine still sees ana.
const no = await update.invoke(ana, { name: 'sw_records_update', arguments: { id: 'r2', values: {}, userId: 'ben' } })
assert.equal(no.isError, true)
assert.equal(no.content, 'FORBIDDEN: Only ben may edit r2.')
// No caller, no call.
const anon = await update.invoke(weaveContext({}), { name: 'sw_records_update', arguments: { id: 'r1', values: {} } })
assert.match(anon.content, /^NO_CALLER/)
console.log('1. assistant tools:', tools.map((t) => t.schema.name).join(', '))

// ── 2. The MCP door from the same catalogue ──
const manifest = buildActionManifest(catalogue, {
  dispatch,
  scopes: { read: ['records.read'], write: ['records.write'], destructive: ['records.write', 'records.delete'], external: ['notices.send'] },
  neverExpose: ['app.credential'], // person-only actions never reach outside assistants
})
assert.deepEqual(manifest.entries.map((e) => [e.toolName, e.scopes]), [
  ['sw_records_delete', ['records.write', 'records.delete']],
  ['sw_records_find', ['records.read']],
  ['sw_records_update', ['records.write']],
])
assert.deepEqual(manifest.visibleTo(['records.read']).tools.map((t) => t.name), ['sw_records_find'])

const endpoint = weaveMcpEndpoint({
  serverInfo: { name: 'actions-door', version: '1.0.0' },
  contextFactory: ({ authInfo, signal }) => {
    const user = authInfo?.extra?.['user']
    if (typeof user !== 'string') throw new Error('no verified caller')
    return weaveContext({ tenantId: 'acme', userId: user, signal })
  },
  tools: manifest.endpointTools,
})
const post = (body: Record<string, unknown>, scopes: string[]) =>
  endpoint.handle({
    method: 'POST',
    headers: { 'content-type': 'application/json', 'mcp-protocol-version': '2025-11-25' },
    body: { jsonrpc: '2.0', id: 1, ...body },
    authInfo: { token: 'verified', clientId: 'desktop-assistant', scopes, extra: { user: 'ana' } },
  })

const listed = await post({ method: 'tools/list' }, ['records.read'])
assert.deepEqual((listed.body as { result: { tools: { name: string }[] } }).result.tools.map((t) => t.name), ['sw_records_find'])
const stepUp = await post({ method: 'tools/call', params: { name: 'sw_records_update', arguments: { id: 'r1', values: {} } } }, ['records.read'])
assert.equal(stepUp.status, 403) // insufficient_scope: the client can ask the person for records.write
const called = await post({ method: 'tools/call', params: { name: 'sw_records_update', arguments: { id: 'r1', values: {} } } }, ['records.write'])
assert.deepEqual((called.body as { result: { structuredContent?: unknown } }).result.structuredContent, { id: 'r1' })
console.log('2. MCP door:', manifest.entries.map((e) => e.toolName).join(', '), '| hash', manifest.hash.slice(0, 19))

assert.deepEqual(ran, ['ana updated r1 via internal', 'ana updated r1 via mcp'])
console.log('OK: one catalogue, two surfaces, every call through the spine as the caller')
