/**
 * Example: browsing an application as the person, with their own login
 *
 * A browser session belongs to one {tenant, person}. It starts from that person's saved sign-in, so the application
 * shows them everything they can do there, and nobody else can drive it:
 * - session owners: a session id used by another person (or the same person in another tenant) is refused;
 * - `BrowserStateStore`: the sealed storage port for sign-in state per tenant + person + host, with expiry.
 *   `createSealedBrowserStateStore({ seal, unseal })` keeps it on any key-value store and never stores plain text;
 * - `browser_save_cookies` saves sealed and tells the model only "saved"; cookie values never reach it;
 * - sign-in is a handoff: the person signs in (and does MFA) themselves in a live view; `browser_handoff_resume`
 *   answers "waiting" until the host marks it done (`markHandoffCompleted`), then saves their sign-in for next time;
 * - `identityProviderHosts`: the person's identity-provider session is reused for an app that signs in through it.
 *
 * Reach for it when an agent must work an application through its UI on someone's behalf.
 *
 * In memory, no browser, no network: a stand-in session pool and a stand-in seal (local helpers, not from a
 * package). In a product, leave `pool` unset and seal with `@weaveintel/encryption` or your KMS.
 *
 * Run: npx tsx examples/packages/tools-browser-person.ts
 */
import assert from 'node:assert/strict'
import { weaveContext, weaveInMemoryPersistence } from '@weaveintel/core'
import {
  createAutomationTools,
  createBrowserAuthTools,
  createDurableBrowserHandoffStore,
  createSealedBrowserStateStore,
  markHandoffCompleted,
  type AutomationSessionPool,
  type BrowserSession,
  type OpenOptions,
} from '@weaveintel/tools-browser'

// ─── Stand-ins (local helpers): a pool whose sessions carry their owner, and a reversible seal ──────────────────
const opened: OpenOptions[] = []
const sessions = new Map<string, BrowserSession>()
const signedInState = { cookies: [{ name: 'sid', value: 'live-session-value', domain: 'app.example.com', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }], origins: [] }
const pool: AutomationSessionPool = {
  async open(url, opts = {}) {
    opened.push(opts)
    const session = {
      id: `s${sessions.size + 1}`, owner: opts.owner, handoffState: 'none',
      page: { url: () => url }, context: { storageState: async () => signedInState },
      settle: async () => {}, touch: () => {}, screenshot: async () => 'iVBORw0KGgo=',
      snapshot: async () => ({ text: `[Page] ${url}`, elements: [] }),
    } as unknown as BrowserSession
    sessions.set(session.id, session)
    return { session, snapshot: await session.snapshot() }
  },
  require: (id) => sessions.get(id)!,
  close: async (id) => { sessions.delete(id) },
}
const seal = (plain: string) => Buffer.from(plain).toString('base64').split('').reverse().join('')
const unseal = (sealed: string) => Buffer.from(sealed.split('').reverse().join(''), 'base64').toString()

const kv = weaveInMemoryPersistence().kv
const stateStore = createSealedBrowserStateStore({ kv, seal, unseal })
const handoffStore = createDurableBrowserHandoffStore()
const options = { pool, stateStore, allowedHosts: ['app.example.com'] }
const browse = createAutomationTools(options)
const auth = createBrowserAuthTools({ ...options, handoffStore, liveView: async () => 'https://live.example.org/v/1' })
const run = async (tools: typeof browse, name: string, ctx: ReturnType<typeof weaveContext>, args: Record<string, unknown>) =>
  tools.find((t) => t.schema.name === name)!.invoke(ctx, { name, arguments: args })

const alice = weaveContext({ tenantId: 'acme', userId: 'alice' })
const bob = weaveContext({ tenantId: 'acme', userId: 'bob' })

// ─── 1. Alice opens the app; it needs a sign-in, so she does it herself in a live view ────────────────────────
const { sessionId } = JSON.parse((await run(browse, 'browser_open', alice, { url: 'https://app.example.com/login' })).content)
const asked = JSON.parse((await run(auth, 'browser_handoff_request', alice, { sessionId, reason: 'Sign in with MFA', kind: 'sign_in' })).content)
assert.equal(JSON.parse((await run(auth, 'browser_handoff_resume', alice, { sessionId, taskId: asked.taskId })).content).status, 'waiting')
assert.equal((await handoffStore.get(asked.taskId))?.liveViewUrl, 'https://live.example.org/v/1')

await markHandoffCompleted(handoffStore, asked.taskId) // the host does this when Alice finishes in the live view
const resumed = JSON.parse((await run(auth, 'browser_handoff_resume', alice, { sessionId, taskId: asked.taskId })).content)
assert.equal(resumed.signInSaved, true)

// ─── 2. Her sign-in is kept sealed, and never shown to the model ────────────────────────────────────────────────
const saved = await run(auth, 'browser_save_cookies', alice, { sessionId })
assert.ok(!saved.content.includes('live-session-value'))
assert.ok(!(await kv.list('')).some((e) => e.value.includes('live-session-value')), 'sealed at rest')

// ─── 3. Next time she starts signed in; Bob does not, and cannot use her session ───────────────────────────────
await run(browse, 'browser_open', alice, { url: 'https://app.example.com/home' })
await run(browse, 'browser_open', bob, { url: 'https://app.example.com/home' })
assert.equal(opened[1]!.storageState?.cookies[0]?.value, 'live-session-value')
assert.equal(opened[2]!.storageState, undefined)
const stolen = await run(browse, 'browser_snapshot', bob, { sessionId })
assert.equal(stolen.metadata?.['refused'], 'not_session_owner')

console.log('tools-browser: sessions owned per person, sign-in by the person, state sealed per tenant+person+host, cookies never shown.')
