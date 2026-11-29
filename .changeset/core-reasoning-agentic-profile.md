---
'@weaveintel/core': minor
---

Reasoning parts and the agent part of a model profile, so one agent runs on any model.

- `Message.reasoning` / `ModelResponse.reasoningParts` / `StreamChunk.reasoningPart`: a model's reasoning as opaque `ReasoningPart`s (text, signed, redacted, encrypted), carried back unchanged to providers that sign it.
- `ModelRequest.reasoning` (`off` / `auto` / `on`, effort, budget) and `ModelRequest.parallelToolCalls`: typed, provider-neutral controls.
- `ModelCapabilityProfile.agentic` (`AgenticProfile`): native or prompted tool calling, parallel calls, forced choice, tool budget, structured answers, reasoning control and replay, inline `<think>` tags, prompt cache, server tools, a measured agent grade. Fails closed to `WEAKEST_AGENT`.
- Helpers: `agenticOf`, `replayableReasoning`, `splitThinkTags`.
