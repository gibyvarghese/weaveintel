---
'@weaveintel/provider-ollama': minor
---

Ollama `think`, thinking out of the text, and a typed error for models without tools.

- `request.reasoning` → `think` (boolean, or an effort word for models that take one), per model row.
- `message.thinking` and inline `<think>` (streamed too) become a readable `text` reasoning part, never sent back.
- "does not support tools" from the server becomes an `UnsupportedContentError` naming `tools`.
- Model rows (`OLLAMA_MODEL_METADATA`) declare `think` and `agentic`; `ollamaCapabilityProfile`, `ollamaThink`. New rows for gpt-oss and Qwen 3.
