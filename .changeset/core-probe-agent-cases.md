---
'@weaveintel/core': minor
---

The conformance probe measures the agent part of a profile, and a streaming `<think>` filter.

- `probeModelProfile` now runs agent cases (fixed, harmless inputs): an unforced native tool call, a forced tool call, two tools in one step, and a two-step tool call with reasoning on where the first step's reasoning is handed back. The result is `profile.agentic` (`toolCalling`, `forcedToolChoice`, `parallelToolCalls`, `structured`, `reasoningReplay`); what cannot be measured comes from `declaredAgentic`. Evidence rows use the new `AgentProbeCase` names; `skipAgentic` turns the cases off. `PROBE_TOOL_VALUE` is exported.
- `createThinkTagFilter`: split `<think>...</think>` out of a stream whose tags are cut across pieces (`startInThink` for templates that open the block themselves).
