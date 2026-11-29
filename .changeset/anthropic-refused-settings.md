---
'@weaveintel/provider-anthropic': minor
---

Structured output now sends a schema Anthropic accepts: numeric, string-length and array-count bounds and a non-false `additionalProperties` are stripped before sending (the caller still validates against the full schema). When a model refuses a sampling setting (`temperature`, `top_p`, `top_k`) or a forced tool choice, the call is sent once more without it and the model is remembered for the process, so later calls skip it. New exports: `sanitizeOutputSchema`, `refusedSettings`, `resetRefusedSettings`, `refusalIn`.
