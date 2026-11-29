---
'@weaveintel/agents': minor
---

One skill on any model.

- `adaptModelForAgent(model, profile)`: a model wrapper that reads the profile's agent part (`agenticOf`) and adapts — prompted tool calling for models without native tools (tools in the system prompt, one fenced JSON call checked against the tool's schema, one repair, otherwise a plain answer that asks the person; tool turns written as text), one tool call per step (`parallelToolCalls: false`, extra calls dropped and reported), a structured fallback with validation, one repair and a typed `StructuredAnswerError`, reasoning requests moved to the model's control, reasoning replayed only when signed (same provider and model), inline `<think>` stripped, and old turns left out to fit a known context size. Also exported: `adaptReasoningRequest`, `promptedToolInstructions`, `readPromptedReply`, `toolTurnsAsText`, `estimateRequestTokens`, `fitToContext`.
- `weaveAgent` keeps a response's `reasoningParts` on the assistant messages it appends (generate and stream), so signed reasoning survives tool steps; `modelOptions` accepts `reasoning` and `parallelToolCalls`.
- Skill sessions: `spec.profile` (adapts the model), `spec.adapt`, `spec.directToolLimit` capped at the profile's `toolBudget` and applied through `spec.deferTools`, planning on by default when the model has no thinking control. Thinking is now sent as the typed `ModelRequest.reasoning` (`thinkingReasoning`, `skillModelOptions`, `skillDirectToolLimit`); `thinkingModelOptions` still returns the old metadata form.
