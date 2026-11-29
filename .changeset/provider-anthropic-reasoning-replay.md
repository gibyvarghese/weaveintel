---
'@weaveintel/provider-anthropic': minor
---

Typed reasoning and signed thinking replay, so tool loops with thinking on work.

- `request.reasoning` maps to `thinking` (`adaptive`, or `enabled` + `budget_tokens` on budget-only models, `disabled` / `between_tools` for off) and `output_config.effort`, following each model row; `metadata.thinking` still wins.
- `thinking` and `redacted_thinking` blocks come back as `reasoningParts` (`signed` with signature, `redacted` with data), tagged `anthropic` and the model; streams fold `signature_delta` into one `reasoningPart` when the block stops.
- Assistant turns replay those parts first, before text and `tool_use`; parts from other providers or models are dropped.
- `parallelToolCalls: false` sets `tool_choice.disable_parallel_tool_use`.
- Model rows declare `thinking` style and an `agentic` profile; `anthropicCapabilityProfile` returns it. New rows for Fable/Mythos, Opus 5.5, Sonnet 5.5 and the Opus 5 / 4.7 / 4.8 / Sonnet 5 / Haiku 5 families.
