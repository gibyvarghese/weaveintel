---
"@weaveintel/core": minor
"@weaveintel/provider-registry": patch
"@weaveintel/provider-openai": patch
---

Strict structured answers and strict tools on OpenAI-compatible servers send a schema strict mode accepts. `toStrictSchema`, `dropAddedNulls` and `readStrictAnswer` move to `@weaveintel/core` (still exported by `@weaveintel/provider-openai`); the registry's OpenAI-compatible adapter sends strict schemas through them and reads answers and tool arguments back as the caller's schema meant them.
