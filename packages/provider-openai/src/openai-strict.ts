// OpenAI strict structured output. The helpers live in @weaveintel/core (strict-schema.ts), so every adapter that
// speaks to a strict server shares one definition; they are re-exported here so existing imports keep working.
export { toStrictSchema, dropAddedNulls, readStrictAnswer } from '@weaveintel/core';
