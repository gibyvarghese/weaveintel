---
'@weaveintel/provider-google': minor
---

Typed reasoning and Gemini thought signatures round-tripped.

- `request.reasoning` → `generationConfig.thinkingConfig`: `thinkingBudget` (2.5; `-1` for auto, the row's floor for off) or `thinkingLevel` (3.x), `includeThoughts` for summaries. `geminiThinkingConfig` is exported.
- `thoughtSignature` is captured on the part that carried it (a functionCall part gets `ref` = its tool call id) and sent back on that same part; text-part signatures go back on the first text part. Works in `weaveGoogleModel` and in the Gemini / Vertex registry adapters (`googleChatBody(request, modelId)`).
- Model rows declare thinking style and `agentic`; `googleCapabilityProfile`.
