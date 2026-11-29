---
'@weaveintel/routing': minor
---

Route by agent minimums from model profiles: `RouteNeeds.agentic` (native tool calling, JSON schema, thinking on request, signed replay, tool budget, agent grade, server tools) drops a target with `agentic_shortfall` (no agent profile = the weakest agent); `SmartModelRouter.route({ agentic })` filters candidates the same way and never falls back to one that lacks them. `agenticShortfall`, `meetsAgenticNeeds`, `mergeAgenticNeeds`. `getModelCapabilityFlags`, `getModelContextWindowK` and `getModelMaxOutputK` take an optional profile whose data wins over the seed name lists.
