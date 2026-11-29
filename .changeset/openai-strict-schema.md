---
'@weaveintel/provider-openai': minor
---

A strict JSON-schema answer now sends a schema OpenAI's strict mode accepts: every property is listed as required, the optional ones become nullable, and every object is closed. The answer is read back as the caller's schema meant it — a null the model had to give for an optional field is removed. New exports: `toStrictSchema`, `dropAddedNulls`, `readStrictAnswer`.
