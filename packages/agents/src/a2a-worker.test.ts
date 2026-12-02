// The A2A worker reaches the remote agent through the host's door: the documented bearer token is sent, and a
// per-call header hook (signing as the person) wins over it.
import { describe, expect, it } from 'vitest'
import type { AgentCard } from '@weaveintel/core'
import { weaveContext } from '@weaveintel/core'
import { weaveA2AWorker } from './index.js'

const URL_ = 'https://agents.example.test/a2a'
const card: AgentCard = {
  name: 'Specialist', description: 'd', version: '1', skills: [],
  capabilities: { streaming: false, pushNotifications: false, extendedAgentCard: false, stateTransitionHistory: false },
  supportedInterfaces: [{ url: URL_, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
}

function fakeFetch(seen: Record<string, string>[]) {
  return async (_url: string, init: RequestInit): Promise<Response> => {
    seen.push({ ...(init.headers as Record<string, string>) })
    const req = JSON.parse(String(init.body)) as { id: string }
    return Response.json({ jsonrpc: '2.0', id: req.id, result: { id: 't1', contextId: 'c1', status: { state: 'TASK_STATE_COMPLETED', timestamp: '' }, artifacts: [{ artifactId: 'a', name: 'out', parts: [{ text: 'answer' }] }], history: [] } })
  }
}

describe('weaveA2AWorker transport', () => {
  it('sends the bearer token through the injected fetch', async () => {
    const seen: Record<string, string>[] = []
    const worker = await weaveA2AWorker({ agentUrl: URL_, agentCard: card, bearerToken: 'svc-token', clientOptions: { fetch: fakeFetch(seen) } })
    const res = await worker.model!.generate(weaveContext({ userId: 'u1' }), { messages: [{ role: 'user', content: 'hi' }] })
    expect(res.content).toBe('answer')
    expect(seen[0]!['authorization']).toBe('Bearer svc-token')
  })

  it('a per-call header hook signs as the person and wins over the static token', async () => {
    const seen: Record<string, string>[] = []
    const worker = await weaveA2AWorker({
      agentUrl: URL_, agentCard: card, bearerToken: 'svc-token',
      clientOptions: { fetch: fakeFetch(seen), getHeaders: async (_u, ctx) => ({ authorization: `Bearer obo-${ctx?.userId ?? 'none'}` }) },
    })
    await worker.model!.generate(weaveContext({ userId: 'person-9' }), { messages: [{ role: 'user', content: 'hi' }] })
    expect(seen[0]!['authorization']).toBe('Bearer obo-person-9')
  })
})
