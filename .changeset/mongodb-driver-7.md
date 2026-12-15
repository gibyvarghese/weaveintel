---
'@weaveintel/memory': minor
'@weaveintel/triggers': minor
'@weaveintel/workflows': minor
'@weaveintel/live-agents': minor
'@weaveintel/encryption': minor
'@weaveintel/cost-governor': minor
---

Move the MongoDB stores to the `mongodb` 7 Node driver (`^7.9.0`, from `^6.16.0`). Driver 6.21.0 carried
CVE-2026-126837 (critical) and CVE-2026-119179 (high), reported by npm as GHSA-qmhq-mh7j-xr7c, GHSA-77w5-j825-v4qm and
GHSA-c5cf-gf4q-92vj. No 6.x release fixes the critical one, and 7.9.0 is the first release clear of all of them.

- `@weaveintel/memory`, `@weaveintel/triggers`, `@weaveintel/workflows` and `@weaveintel/live-agents` depend on
  `mongodb ^7.9.0`. `@weaveintel/encryption` and `@weaveintel/cost-governor` now ask for the optional peer
  `mongodb ^7.9.0`.
- No change to any weaveIntel API: the stores keep their options and behaviour. If your app passes its own `Db` into a
  MongoDB store, upgrade its `mongodb` to 7.9 or later as well, so both sides use the same driver types.
- The 7.x driver needs Node.js 20.19 or later.

examples: none @weaveintel/memory — dependency upgrade only, no API change
examples: none @weaveintel/triggers — dependency upgrade only, no API change
examples: none @weaveintel/workflows — dependency upgrade only, no API change
examples: none @weaveintel/live-agents — dependency upgrade only, no API change
examples: none @weaveintel/encryption — dependency upgrade only, no API change
examples: none @weaveintel/cost-governor — dependency upgrade only, no API change
