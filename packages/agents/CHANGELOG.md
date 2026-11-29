# @weaveintel/agents

## 0.4.0

### Minor Changes

- 164b3fe: `weaveA2AWorker` reaches the remote agent through the host's door.
  - `bearerToken` is now sent as `Authorization: Bearer <token>` (it was documented but never used).
  - New `clientOptions: { fetch, getHeaders }` for the default client: the host's own outbound `fetch`, and a per-call `getHeaders(url, ctx)` that signs each call as the person. A `getHeaders` hook wins over `bearerToken`; a given `client` still wins over both.

- 6820dc8: One skill on any model.
  - `adaptModelForAgent(model, profile)`: a model wrapper that reads the profile's agent part (`agenticOf`) and adapts — prompted tool calling for models without native tools (tools in the system prompt, one fenced JSON call checked against the tool's schema, one repair, otherwise a plain answer that asks the person; tool turns written as text), one tool call per step (`parallelToolCalls: false`, extra calls dropped and reported), a structured fallback with validation, one repair and a typed `StructuredAnswerError`, reasoning requests moved to the model's control, reasoning replayed only when signed (same provider and model), inline `<think>` stripped, and old turns left out to fit a known context size. Also exported: `adaptReasoningRequest`, `promptedToolInstructions`, `readPromptedReply`, `toolTurnsAsText`, `estimateRequestTokens`, `fitToContext`.
  - `weaveAgent` keeps a response's `reasoningParts` on the assistant messages it appends (generate and stream), so signed reasoning survives tool steps; `modelOptions` accepts `reasoning` and `parallelToolCalls`.
  - Skill sessions: `spec.profile` (adapts the model), `spec.adapt`, `spec.directToolLimit` capped at the profile's `toolBudget` and applied through `spec.deferTools`, planning on by default when the model has no thinking control. Thinking is now sent as the typed `ModelRequest.reasoning` (`thinkingReasoning`, `skillModelOptions`, `skillDirectToolLimit`); `thinkingModelOptions` still returns the old metadata form.

- 739266c: Skill sessions and interaction primitives, plus three agent-loop fixes.
  - **Fix:** the per-tool HITL interrupt now honours `schema.requiresApproval` (what `defineTool`/`weaveTool` set); the
    old `requireApproval` spelling still works. Before, a per-tool approval never fired.
  - **Fix:** tools registered mid-run (e.g. by a `find_tools` call) are offered to the model on the next step
    (definitions are re-read each step, rebuilt only when the registry changes), and with `handoffs` configured the
    registry is a live overlay instead of a copy, so such tools are callable too.
  - `AgentResult.messages` now carries the run's conversation (it was always empty).
  - New `weaveAgent` option `modelOptions` (metadata, maxTokens, …) sent on every model call — how thinking/reasoning
    options reach the provider.
  - New `EndTurnSignal` / `endTurnOf`: a tool can end the turn (`status: 'needs_approval'`, `metadata.endTurn`).
  - New interaction primitives: `createAskPersonTool` (typed answers, refuses secret-asking prompts), `answerToText`,
    `createHandoffTool`, `createPendingToolCall` (exact call + sha-256 digest + owner + expiry), `confirmDecision`,
    `runConfirmedToolCall` (runs once through an injected confirm wrapper), and never-success texts for decline,
    change, expiry and mismatch.
  - New `weaveSkillSession` with a `SkillRunStore` port (compare-and-set) and `createInMemorySkillRunStore`: one turn
    per request, ending in answer, question, confirm, completed or failed; owner-checked, single-use resumes; thinking
    (adaptive or budget), planning, reflection and verification passed through.

- 2f1d09d: New `weaveSubagentTool(options)`: a `delegate` tool for a lead agent. Inside one turn the lead hands bounded briefs
  (`objective`, `output_format`, `tools`, `limits`) to a few helper agents at once and reads their answers joined.
  - Host-bounded: `maxAgents` caps briefs per call and per lead run; per-agent steps, tool calls and tokens; an overall
    token (`maxTotalTokens`) or money (`maxCostUsd` + `pricing`) budget; a timeout and a concurrency. Limits are enforced
    by the swarm guard; a call over a cap is refused in words the lead can act on. The tool description carries the
    effort-scaling guidance (1 agent for a lookup, 2–4 for a comparison).
  - Read-only helpers, fail closed: only tools from the host registry explicitly marked `riskLevel: 'read-only'` (and not
    needing approval), narrowed to the brief's `tools` and `allowedTools`. Writes, approval tools and tools with no
    `riskLevel` are never given; excluded unmarked tools are named in the result's note. `treatUnmarkedAsReadOnly: true`
    restores core's read-only default for registries that mark every write. A helper may `propose_write`; proposals come
    back to the lead untouched and never run.
  - Same caller: the parent `ExecutionContext` passes through (identity, tenant, trace, runtime), never widened.
  - `modelFor(brief)` picks each helper's model; return `{ model, profile }` to adapt it (`adaptModelForAgent`, tool
    budget from `agenticOf`).
  - Results are fenced data with index, status (`done` / `over_budget` / `failed` / `timed_out`), answer, proposals
    and usage; one failing helper never fails the others. `onEvent` hears started / tool_call / finished / refused
    with tool names only. `runBriefs(ctx, briefs)` runs briefs without a lead model.

### Patch Changes

- 65997db: Reading a model's text no longer risks polynomial time on hostile output. `splitThinkTags` and the fenced-block reads
  in `jsonFromText` and `readPromptedReply` scan linearly instead of using lazy regexes. Results are unchanged. New
  `fencedBlocks(text, lang?, limit?)` in core returns the bodies of fenced blocks.
- Updated dependencies [164b3fe]
- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [d20ceb5]
  - @weaveintel/a2a@0.5.0
  - @weaveintel/core@0.4.0
  - @weaveintel/cost-governor@0.2.3
  - @weaveintel/guardrails@0.2.3
  - @weaveintel/human-tasks@0.1.5
  - @weaveintel/memory@0.1.5
  - @weaveintel/prompts@0.2.5
  - @weaveintel/testing@0.1.4

## 0.3.2

### Patch Changes

- Updated dependencies [7ea3691]
  - @weaveintel/a2a@0.4.0

## 0.3.1

### Patch Changes

- Updated dependencies [b29c076]
- Updated dependencies [b57835c]
  - @weaveintel/a2a@0.3.0
  - @weaveintel/core@0.3.1

## 0.3.0

### Minor Changes

- Swarms: a group of agents set to work on one task, driven by a definition that is plain data (`weaveSwarm`, also at the `@weaveintel/agents/swarm` subpath). Five patterns (plan/fan-out/join, map-reduce, pipeline, independent attempts with a judge, lead with helpers); hard limits on agents, steps, model calls, tokens, cost and time; failures reported, never hidden; worker output passed as fenced data with tool calls checked through the host's permission and approval ports; watch, cancel and resume through a `SwarmRunStore` port; `validateSwarmDefinition` and `estimateSwarm` for previewing a definition. Nothing existing changes.

## 0.2.2

### Patch Changes

- Updated dependencies
- Updated dependencies [7852b9b]
  - @weaveintel/core@0.3.0
  - @weaveintel/guardrails@0.2.2
  - @weaveintel/testing@0.1.3
  - @weaveintel/a2a@0.2.1
  - @weaveintel/cost-governor@0.2.2
  - @weaveintel/human-tasks@0.1.4
  - @weaveintel/memory@0.1.4
  - @weaveintel/prompts@0.2.4

## 0.2.1

### Patch Changes

- Updated dependencies [766246e]
- Updated dependencies [766246e]
  - @weaveintel/a2a@0.2.0
  - @weaveintel/core@0.2.0
  - @weaveintel/cost-governor@0.2.1
  - @weaveintel/guardrails@0.2.1
  - @weaveintel/human-tasks@0.1.3
  - @weaveintel/memory@0.1.3
  - @weaveintel/prompts@0.2.3
  - @weaveintel/testing@0.1.2

## 0.2.0

### Changed (fail-closed default)

- Tool results are quarantined before they re-enter the prompt (`toolResultQuarantine`, default on):
  each tool message is fenced with a per-run fence named in the system prompt, and a result from a tool
  that declares `schema.returns` must match it or it is withheld. `steps` keep the raw result (GAPS
  G-WI-2, platform-architecture §7.4 item 10).
- Structured output (`outputSchema`) is validated against the whole schema, not only required keys.

### Deprecated

- `createAclAwareRagApp`: its ACL lives only in prompt text. Emits a one-time `DeprecationWarning`
  (`WEAVEINTEL_ACL_RAG_PROMPT_ONLY`); enforce access in retrieval instead (G-WI-12, §7.4 item 5).
