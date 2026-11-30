/**
 * Example: A remote A2A agent as a supervisor worker, called as the person (@weaveintel/agents)
 *
 * ─── What this shows ────────────────────────────────────────────────────────
 * `weaveA2AWorker()` turns a remote A2A agent into a worker a supervisor can delegate to. Two ways to give it a
 * credential:
 *   - `bearerToken`: one static token, for a service account (now actually sent on every call);
 *   - `clientOptions: { fetch, getHeaders }`: the host's own outbound door, and a header hook that receives the
 *     call's context, so each call is signed as the person (a token exchanged for them). The hook wins over the token.
 *
 * The remote agent here is an in-memory `fetch`, so the example runs offline with no keys.
 *
 * ─── When to reach for it ───────────────────────────────────────────────────
 * A supervisor that should hand a bounded, quick question to an agent in another system and wait for the answer.
 * For long work that should be started and followed, use `weaveRemoteAgentTool` / `followRemoteTask` from
 * `@weaveintel/a2a` (see examples/packages/a2a-remote-agent.ts).
 *
 * Run: npx tsx examples/packages/agents-a2a-worker-door.ts
 */
import assert from 'node:assert/strict'
import type { AgentCard } from '@weaveintel/core'
import { weaveContext } from '@weaveintel/core'
import { weaveA2AWorker } from '@weaveintel/agents'

const URL_ = 'https://agents.example.test/a2a'
const card: AgentCard = {
  name: 'Specialist', description: 'Answers questions about devices', version: '1', skills: [],
  capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false, stateTransitionHistory: false },
  supportedInterfaces: [{ url: URL_, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
}

const seen: string[] = []
const door = async (_url: string, init: RequestInit): Promise<Response> => {
  seen.push((init.headers as Record<string, string>)['authorization'] ?? '')
  const req = JSON.parse(String(init.body)) as { id: string }
  return Response.json({ jsonrpc: '2.0', id: req.id, result: {
    id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED', timestamp: new Date().toISOString() },
    artifacts: [{ artifactId: 'a', name: 'answer', parts: [{ text: 'The spare laptop is in locker 4.' }] }], history: [],
  } })
}

async function main(): Promise<void> {
  // A service account: the static token is sent through the host's door.
  const svc = await weaveA2AWorker({ agentUrl: URL_, agentCard: card, bearerToken: 'svc-token', clientOptions: { fetch: door } })
  const a = await svc.model!.generate(weaveContext({ userId: 'person-1' }), { messages: [{ role: 'user', content: 'Where is the spare laptop?' }] })
  assert.equal(a.content, 'The spare laptop is in locker 4.')

  // As the person: the hook signs each call for whoever the call runs as.
  const asPerson = await weaveA2AWorker({
    agentUrl: URL_, agentCard: card, bearerToken: 'svc-token',
    clientOptions: { fetch: door, getHeaders: async (_url, ctx) => ({ authorization: `Bearer obo-${ctx?.userId ?? 'none'}` }) },
  })
  await asPerson.model!.generate(weaveContext({ userId: 'person-2' }), { messages: [{ role: 'user', content: 'Where is the spare laptop?' }] })

  assert.deepEqual(seen, ['Bearer svc-token', 'Bearer obo-person-2'])
  console.log('worker calls signed as:', seen.map((s) => s.replace(/^Bearer /, '')).join(', '))
}

main().catch((e: unknown) => { console.error(e); process.exit(1) })
