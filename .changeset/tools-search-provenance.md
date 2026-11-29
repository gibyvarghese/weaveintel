---
"@weaveintel/tools": minor
---

Deferred tools and tool search: `createDeferredToolRegistry` wraps a registry of allowed tools and, past a direct limit (default 15), offers only `find_tools({ query, limit? })` plus always-loaded tools; a search ranks the allowed tools (words over name, description and parameter names, fused by rank with an optional injected `embed`) and loads the matches for the next step. A tool outside the allowed set can never be found. Also `rankTools`, `fuseToolRankings`, `toolSearchTokens`.

Provenance guard: `createProvenanceGuardedRegistry` / `createProvenanceGuardedTool` refuse a side-effecting call whose record-reference inputs (`x-reference` on the property, `referenceProperty` helper; arrays checked item by item) are not values the run has seen, with a recoverable model-readable message. Reads feed `onSeen` (`seenValuesOf`). The effect comes from the host-set `riskLevel` (`toolEffectOf`: `external-side-effect` sends). The pure check is `provenanceProblem`.
