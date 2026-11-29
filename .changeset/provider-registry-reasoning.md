---
'@weaveintel/provider-registry': minor
---

Reasoning through Bedrock Converse and the OpenAI-compatible family, and the agent part on model rows.

- `ModelDescription.reasoning` (`effort` / `budget` / `adaptive`) and `ModelDescription.agentic`; `profileOfModel` carries `agentic` over.
- Bedrock: `request.reasoning` → `additionalModelRequestFields.thinking`; `reasoningContent` (`reasoningText` with signature, `redactedContent`) returned as parts and replayed at the front of the assistant turn; streams emit a whole part on `contentBlockStop`. `BEDROCK_MODEL_PRESETS` / `describeBedrockModel` fill Claude rows from data (a host row wins).
- OpenAI-compatible: `reasoning_content` / `reasoning` and inline `<think>` (also in streams) become readable `text` parts tagged with the adapter kind, never sent back. New quirks: `reasoningEffort` (on for Groq, vLLM and Azure OpenAI presets), `parallelToolCalls`, `thinkOpensImplicitly`.
