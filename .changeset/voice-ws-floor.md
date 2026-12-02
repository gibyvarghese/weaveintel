---
'@weaveintel/voice': patch
---

`ws` floor raised from `^8.0.0` to `^8.23.0`. Versions 8.0.0 to 8.22.2 can be made to exhaust memory through unbounded automatic pong responses (GHSA-37g9-w4hg-h9qr); 8.23.0 is the first patched release. No API change.

examples: none @weaveintel/voice — a dependency floor only; nothing a caller writes or sees changes, so there is no behaviour for an example to show.
