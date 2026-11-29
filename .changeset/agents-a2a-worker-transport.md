---
'@weaveintel/agents': minor
---

`weaveA2AWorker` reaches the remote agent through the host's door.

- `bearerToken` is now sent as `Authorization: Bearer <token>` (it was documented but never used).
- New `clientOptions: { fetch, getHeaders }` for the default client: the host's own outbound `fetch`, and a per-call `getHeaders(url, ctx)` that signs each call as the person. A `getHeaders` hook wins over `bearerToken`; a given `client` still wins over both.
