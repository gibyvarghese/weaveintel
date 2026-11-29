---
'@weaveintel/provider-openai': minor
---

Typed reasoning on Chat Completions and a chat model over the Responses API that keeps reasoning between tool steps.

- Chat Completions: `request.reasoning` → `reasoning_effort` (off → `minimal` / `none` per row), `parallelToolCalls` → `parallel_tool_calls`; `metadata.reasoningEffort` still wins.
- `weaveOpenAIResponsesChatModel`: the `Model` contract over `/responses`, stateless with `include: ['reasoning.encrypted_content']`; reasoning items come back as `encrypted` parts (`ref` = item id, summary as text) and are replayed as `reasoning` input items before the function calls. `buildResponsesInput` is exported.
- Model rows moved to data with `reasoning` style and `agentic`; `openaiCapabilityProfile(modelId, 'chat' | 'responses')`.
