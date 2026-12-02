# @weaveintel/provider-ollama

## 0.2.1

### Patch Changes

- Updated dependencies [d0c607b]
  - @weaveintel/tools@0.4.0

## 0.2.0

### Minor Changes

- adc6816: Ollama `think`, thinking out of the text, and a typed error for models without tools.
  - `request.reasoning` → `think` (boolean, or an effort word for models that take one), per model row.
  - `message.thinking` and inline `<think>` (streamed too) become a readable `text` reasoning part, never sent back.
  - "does not support tools" from the server becomes an `UnsupportedContentError` naming `tools`.
  - Model rows (`OLLAMA_MODEL_METADATA`) declare `think` and `agentic`; `ollamaCapabilityProfile`, `ollamaThink`. New rows for gpt-oss and Qwen 3.

### Patch Changes

- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [d20ceb5]
- Updated dependencies [9345001]
- Updated dependencies [5cbd10d]
  - @weaveintel/core@0.4.0
  - @weaveintel/tools@0.3.0

## 0.1.4

### Patch Changes

- Bring `feat/file-understanding` to `main`, so its packages can be published from here.

  These versions were only ever served from a private registry. npm had `core`, `guardrails`, `routing` and
  `provider-google` under the same or lower numbers but different code, and had no `provider-registry` at all.
  - **core (breaking, hence minor on 0.x).** The strict outbound guard is merged with `main`'s hardened egress.
    - `allowLoopback` now defaults to `false`. Callers that reach this machine opt in; `provider-ollama`,
      `provider-llamacpp` and `a2a` already do.
    - A hostname that does not resolve is refused.
    - One address classifier (`classifyAddress`) is used for literals, resolved addresses and the connect-time pin.
      It also covers CGNAT, NAT64 and the other special ranges.
    - Every request and every redirect hop is pinned with `pinnedFetch` / `pinnedLookup`, and the resolver can be
      supplied with `OutboundUrlPolicy.lookup`.
    - Kept from `main`:
      - A redirect to another origin is refused unless `allowCrossOriginRedirects` is set. It must then be a bodyless
        GET or HEAD, and it carries no caller header at all.
      - Known metadata addresses are refused even when private networks are allowed.
      - `allowInsecureHttp` is available for trusted hosts.
      - `hardenedFetch` keeps the `follow`, `manual` and `error` redirect modes.
    - Also added: capability profiles, a conformance probe and a typed refusal for unreadable content.
  - **extraction:** a file-understanding service with in-house readers, schema-forced extraction and validation, and
    guarded file sources.
  - **routing:** a rule router over plain rows, and filtering on the input capabilities a request needs.
  - **provider-google:** Gemini and Vertex AI as registry adapters.
  - **provider-registry:** new on npm. Model providers as data, with keys fetched per call and a guarded transport.
  - **observability:** the OTLP sink still reaches a collector on this machine (`http://localhost:4318`) by default, now
    that core no longer allows loopback unless asked. Private networks and non-loopback HTTP still need `egressPolicy`.
  - **guardrails, testing and providers:** the file-content fence, the fake provider servers, and file, PDF and audio
    parts that are sent properly or refused by name.

- Updated dependencies
  - @weaveintel/core@0.3.0
  - @weaveintel/tools@0.2.2

## 0.1.2

### Patch Changes

- Updated dependencies [766246e]
  - @weaveintel/core@0.2.0
  - @weaveintel/tools@0.2.1

## 0.1.3

### Changed

- Says `allowLoopback: true` explicitly: a local Ollama server stays reachable under `@weaveintel/core` 0.2.0,
  which makes loopback opt-in. No behaviour change on 0.1.x.

## 0.1.2

### Changed

- An image link or a non-image part is refused with `UnsupportedContentError` instead of becoming placeholder
  text.
