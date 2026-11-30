# @weaveintel/core

## 0.4.0

### Minor Changes

- adc6816: The conformance probe measures the agent part of a profile, and a streaming `<think>` filter.
  - `probeModelProfile` now runs agent cases (fixed, harmless inputs): an unforced native tool call, a forced tool call, two tools in one step, and a two-step tool call with reasoning on where the first step's reasoning is handed back. The result is `profile.agentic` (`toolCalling`, `forcedToolChoice`, `parallelToolCalls`, `structured`, `reasoningReplay`); what cannot be measured comes from `declaredAgentic`. Evidence rows use the new `AgentProbeCase` names; `skipAgentic` turns the cases off. `PROBE_TOOL_VALUE` is exported.
  - `createThinkTagFilter`: split `<think>...</think>` out of a stream whose tags are cut across pieces (`startInThink` for templates that open the block themselves).

- 634d6ab: Reasoning parts and the agent part of a model profile, so one agent runs on any model.
  - `Message.reasoning` / `ModelResponse.reasoningParts` / `StreamChunk.reasoningPart`: a model's reasoning as opaque `ReasoningPart`s (text, signed, redacted, encrypted), carried back unchanged to providers that sign it.
  - `ModelRequest.reasoning` (`off` / `auto` / `on`, effort, budget) and `ModelRequest.parallelToolCalls`: typed, provider-neutral controls.
  - `ModelCapabilityProfile.agentic` (`AgenticProfile`): native or prompted tool calling, parallel calls, forced choice, tool budget, structured answers, reasoning control and replay, inline `<think>` tags, prompt cache, server tools, a measured agent grade. Fails closed to `WEAKEST_AGENT`.
  - Helpers: `agenticOf`, `replayableReasoning`, `splitThinkTags`.

- 6820dc8: Structured answers on any model: `structuredFallbackRequest` (a JSON-schema request downgraded to JSON mode or a prompted fenced block, the schema written into the system prompt), `structuredInstruction`, `withSystemText`, `jsonFromText` (JSON read out of fences, sentences and `<think>` text) and the typed `StructuredAnswerError` / `isStructuredAnswerError`.
- d20ceb5: Strict structured answers and strict tools on OpenAI-compatible servers send a schema strict mode accepts. `toStrictSchema`, `dropAddedNulls` and `readStrictAnswer` move to `@weaveintel/core` (still exported by `@weaveintel/provider-openai`); the registry's OpenAI-compatible adapter sends strict schemas through them and reads answers and tool arguments back as the caller's schema meant them.

### Patch Changes

- 65997db: Reading a model's text no longer risks polynomial time on hostile output. `splitThinkTags` and the fenced-block reads
  in `jsonFromText` and `readPromptedReply` scan linearly instead of using lazy regexes. Results are unchanged. New
  `fencedBlocks(text, lang?, limit?)` in core returns the bodies of fenced blocks.

## 0.3.1

### Patch Changes

- b57835c: Raise vulnerable dependency floors flagged by npm audit and Trivy.
  - `@weaveintel/core`, `@weaveintel/sandbox`: `undici` `^6.27.0` → `^6.29.1` (TLS options dropped in `Agent`, CRLF injection, retry-interceptor desync and several DoS advisories).
  - `@weaveintel/mcp-client`, `@weaveintel/mcp-server`: `@modelcontextprotocol/sdk` `^1.29.0` → `^1.32.2` (OAuth credential leak to a server-chosen authorization server, cross-service bearer tokens, unbounded request bodies, cross-origin redirect header re-send).
  - `@weaveintel/upgrade`: `zod` `^4.3.6` → `^4.6.6` (memory exhaustion on oversized constrained collections).
  - `@weaveintel/api-client`: `zod` `^3.23.0` → `^4.6.6`. No zod 3 release fixes GHSA-mrhx-c7xc-m3w5. The exported schemas are now zod 4 schemas, so a consumer that composes them with its own zod 3 instance must move to zod 4 (`z.infer` types are unchanged).

  examples: none @weaveintel/core — dependency floor bump only, no API change
  examples: none @weaveintel/sandbox — dependency floor bump only, no API change
  examples: none @weaveintel/mcp-client — dependency floor bump only, no API change
  examples: none @weaveintel/mcp-server — dependency floor bump only, no API change
  examples: none @weaveintel/upgrade — dependency floor bump only, no API change
  examples: none @weaveintel/api-client — schemas unchanged; only the zod major they are built with

## 0.3.0

### Minor Changes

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

## 0.2.0

### Minor Changes

- 766246e: Validate every redirect with hardened egress and reject cross-origin redirects by
  default. The explicit cross-origin opt-in only permits bodyless GET/HEAD requests
  and strips caller headers. Metadata addresses remain blocked when private
  network access is enabled. Trusted hosts can explicitly permit non-loopback HTTP.

  A2A webhooks and OTLP exports now use hardened egress. Private collectors require
  an explicit host policy, and failed OTLP batches are reported instead of being
  silently discarded. Existing cross-origin redirects and private endpoints may
  require configuration changes.

### Changed (breaking)

- **`allowLoopback` defaults to `false`.** The outbound guard used to let `http://localhost` / `127.0.0.1` / `::1`
  through unless a caller said otherwise; a caller that must reach this machine (a local model server, a local
  agent) now says `policy: { allowLoopback: true }`. `provider-ollama`, `provider-llamacpp` and `a2a` do.
- **A hostname that does not resolve is refused** (`ENOTFOUND`, `EAI_AGAIN`, `EAI_FAIL`, `ENODATA`, or no address at
  all). It used to be let through "to fail naturally", which made the guard fail open (security test S3-SSRF-2).

### Fixed (security test wave 4)

- **One classifier for every address the guard judges** (`classifyAddress`): literals, every address a name
  resolves to, and the connect-time pin. CGNAT 100.64/10, NAT64 64:ff9b::/96, IPv4-compatible ::a.b.c.d, 0/8,
  192.0.0.0/24, 198.18/15, multicast and reserved space were classed as public and connected to (S3-SSRF-1).
- **Every redirect hop is pinned** (S3-SSRF-3): `followRedirectsSafely` connects each hop through the new
  `pinnedFetch` (undici's own fetch with a connect-time lookup hook, `pinnedLookup`) instead of the global fetch,
  so the address connected to is the address checked. Credentials (`authorization`, `cookie`, `x-api-key`,
  `api-key`, …) are dropped when a hop leaves the origin.

### Added

- `pinnedFetch`, `pinnedLookup`, `OutboundLookup`, and `OutboundUrlPolicy.lookup` (the resolver the pre-check and
  the pin share — for tests and hosts with their own resolver).

## 0.1.3

### Added

- **Capability profiles** (`ModelCapabilityProfile`): what a model or connection can read and do, as data —
  vision, PDF, audio input, other document types by MIME type, structured output, tool use, context size,
  embedding size and inputs. Profiles fail closed: anything not stated is not supported.
- **What a request needs** (`requiredFeatures`, `missingFeatures`, `profileSupports`, `assertProfileSupports`),
  in the short vocabulary routers already use: `vision`, `pdf`, `audio_in`, `structured_output`, `tools`,
  `document:<mime>`.
- **`UnsupportedContentError`** (code `UNSUPPORTED_CONTENT`, never retryable): the typed refusal adapters
  throw instead of replacing a file with placeholder text. It names the missing capability.
- **Capability ids** `Capabilities.PdfInput`, `AudioInput`, `DocumentInput`, `ImageEmbedding`.
- **Conformance probe** (`probeModelProfile`): a one-word chat, a 32×32 red square, a one-line PDF, a JSON-schema
  question, one tool offer and one embedding, returning the MEASURED profile with evidence per check.
- **Optional multimodal embedding shape** (`MultimodalEmbeddingRequest`, `MultimodalEmbeddingModel`): text or
  image inputs; every vector carries its model and size. `asMultimodalEmbeddingModel` puts a text model behind
  it and refuses images. `EmbeddingResponse` gains an optional `dimensions`.
- **Strict address classification** (`classifyAddress`, `isPublicAddress`) for fetching URLs a person supplied:
  only public unicast passes (blocks loopback, RFC 1918, link-local and metadata, CGNAT, 0/8, benchmarking,
  documentation, multicast, reserved, ULA, IPv4-mapped / IPv4-compatible / NAT64 forms, 6to4 and Teredo).
