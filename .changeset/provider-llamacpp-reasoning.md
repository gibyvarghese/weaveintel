---
'@weaveintel/provider-llamacpp': minor
---

llama-server reasoning: `reasoning_format`, `<think>` stripping, and a host-declared agent part.

- A request with `reasoning` asks for `reasoning_format` (default `deepseek`); `off` sends `chat_template_kwargs.enable_thinking: false`.
- `reasoning_content` and inline `<think>` (streamed too; `thinkOpensImplicitly` for templates that open it) become one readable `text` part, never sent back.
- `parallelToolCalls` → `parallel_tool_calls`; options `reasoningFormat`, `thinkOpensImplicitly`, `agentic`; `llamacppCapabilityProfile`.
