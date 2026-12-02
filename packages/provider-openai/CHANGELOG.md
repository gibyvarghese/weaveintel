# @weaveintel/provider-openai

## 0.2.1

### Patch Changes

- Updated dependencies [d0c607b]
  - @weaveintel/tools@0.4.0

## 0.2.0

### Minor Changes

- 51cf875: A strict JSON-schema answer now sends a schema OpenAI's strict mode accepts: every property is listed as required, the optional ones become nullable, and every object is closed. The answer is read back as the caller's schema meant it — a null the model had to give for an optional field is removed. New exports: `toStrictSchema`, `dropAddedNulls`, `readStrictAnswer`.
- adc6816: Typed reasoning on Chat Completions and a chat model over the Responses API that keeps reasoning between tool steps.
  - Chat Completions: `request.reasoning` → `reasoning_effort` (off → `minimal` / `none` per row), `parallelToolCalls` → `parallel_tool_calls`; `metadata.reasoningEffort` still wins.
  - `weaveOpenAIResponsesChatModel`: the `Model` contract over `/responses`, stateless with `include: ['reasoning.encrypted_content']`; reasoning items come back as `encrypted` parts (`ref` = item id, summary as text) and are replayed as `reasoning` input items before the function calls. `buildResponsesInput` is exported.
  - Model rows moved to data with `reasoning` style and `agentic`; `openaiCapabilityProfile(modelId, 'chat' | 'responses')`.

### Patch Changes

- d20ceb5: Strict structured answers and strict tools on OpenAI-compatible servers send a schema strict mode accepts. `toStrictSchema`, `dropAddedNulls` and `readStrictAnswer` move to `@weaveintel/core` (still exported by `@weaveintel/provider-openai`); the registry's OpenAI-compatible adapter sends strict schemas through them and reads answers and tool arguments back as the caller's schema meant them.
- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [d20ceb5]
- Updated dependencies [9345001]
- Updated dependencies [5cbd10d]
  - @weaveintel/core@0.4.0
  - @weaveintel/tools@0.3.0
  - @weaveintel/resilience@0.1.4

## 0.1.3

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
  - @weaveintel/resilience@0.1.3
  - @weaveintel/tools@0.2.2

## 0.1.2

### Patch Changes

- Updated dependencies [766246e]
  - @weaveintel/core@0.2.0
  - @weaveintel/resilience@0.1.2
  - @weaveintel/tools@0.2.1

### Changed

- Chat content parts are sent properly or refused with `UnsupportedContentError`; the `[file content]`
  placeholder is gone. PDFs go as `file` parts (`file_data`, a neutral file name) on models that read PDFs,
  wav and mp3 audio as `input_audio` on audio-input models; anything else is refused naming the capability.
- `gpt-4o`, `gpt-4.1` and `gpt-5` models declare `PdfInput`; `gpt-4o*-audio*` models declare `AudioInput`.
- Embedding responses carry `dimensions`.

### Added

- `toOpenAIChatPart` is exported.
