---
'@weaveintel/agents': minor
---

New `weaveSubagentTool(options)`: a `delegate` tool for a lead agent. Inside one turn the lead hands bounded briefs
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
