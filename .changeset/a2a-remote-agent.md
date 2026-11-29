---
'@weaveintel/a2a': minor
---

Hand a task to an agent in another system, and follow it.

- `weaveRemoteAgentTool(options)`: a core `Tool` (default name `ask_remote_agent`, input `{ task, context? }`) built from an agent card, or from a URL with discovery on the first call. It starts the task (`returnImmediately`) and returns at once with `{ taskId, state }` in `metadata.remoteTask`; with `waitMs` it returns the result when the task finishes in time. The card's skills go into the description. `riskLevel` defaults to `read-only` and the host may raise it; `onStarted` lets the host record the run.
- `followRemoteTask(client, agentUrl, taskId, options)`: follows a task by `SubscribeToTask` when the card streams, else by `GetTask` polling with backoff, and falls back to polling when a stream drops. It yields normalized updates (`working | input_required | auth_required | completed | failed | canceled | rejected`, with the agent's text and capped artifacts) and ends at a terminal state or when the task waits on the caller. It takes an `AbortSignal` (stop following; `cancelOnAbort` also cancels remotely), `cancel()`, a `timeoutMs` that cancels the remote task, and `onUpdate`.
- `startRemoteTask`, `answerRemoteTask` (the person's reply to an `input_required` task), `normalizeRemoteTask`, `remoteTaskState`, `renderRemoteTaskForModel` (remote text fenced as data with `REMOTE_AGENT_UNTRUSTED_NOTE`, using `@weaveintel/guardrails` spotlighting), `describeRemoteAgent`.
- Client: `getHeaders(url, ctx)` now receives the call's `ExecutionContext`, so a host can sign each call as the person (token exchange, on-behalf-of); `discover(url, ctx?)` passes it too (`A2AHttpClient`). Header values are scrubbed from every error the client raises, a failing header hook is reported as `AUTH_FAILED` without its message, and URLs in errors and span attributes lose their query string and user info (`a2aSafeUrl`). Existing callers are unchanged.
- New dependency: `@weaveintel/guardrails`.
