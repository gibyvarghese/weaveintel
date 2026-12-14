# WeaveIntel Examples

This directory contains runnable TypeScript examples organized into three tiers.

## The rule: every library change ships an example

Each change to a published `@weaveintel/*` package adds or updates an example here. The example:
- uses public entry points only;
- asserts its own results;
- says in a header comment what it shows and when to use it;
- gets a row in the tables below.

CI checks this with `npm run check:examples-updated`. The full rule is in [`../CLAUDE.md`](../CLAUDE.md).

## Folder structure

```
examples/
├── packages/      ← one-per-package, fully in-memory, no API keys needed
├── use-cases/     ← multi-package scenarios wired around a realistic problem
├── with-llm/      ← full-stack examples that call a real LLM (API key required)
└── *.ts           ← legacy numbered files (backward-compat, still runnable)
```

---

## `examples/packages/` — Package showcase examples

Each file demonstrates one `@weaveintel/*` package in isolation with no external
services and no API keys. This is the right starting point when you want to
understand what a single package does and how to configure it.

| File | Package | What it demonstrates |
|------|---------|----------------------|
| `skills-definitions.ts` | `@weaveintel/skills` (`./definitions`) | Agents and skills as versioned tenant rows: an assistant drafts through tools, a person publishes, patch, diff, roll back; approvals as configuration; prompt bindings; `planAgent` with provenance; store contract |
| `resilience.ts` | `@weaveintel/resilience` | Token bucket, circuit breaker, retry, concurrency limiter, endpoint registry |
| `tenancy.ts` | `@weaveintel/tenancy` | Config override layers, entitlement gating, budget enforcement |
| `extraction.ts` | `@weaveintel/extraction` | Document transform pipeline, metadata/entity/code/task stages |
| `artifacts.ts` | `@weaveintel/artifacts` | Artifact CRUD, versioning, policy validation, reference resolution |
| `notifications-transports.ts` | `@weaveintel/notifications` (`./transports`) | Real delivery from channel rows and a connection's credential: SendGrid email, Twilio SMS, SMTP (STARTTLS, AUTH PLAIN), Web Push with VAPID (RFC 8291 encryption); the provider catalogue as data |
| `collaboration.ts` | `@weaveintel/collaboration` | Shared sessions, collaboration events, run subscriptions, handoff lifecycle |
| `plugins.ts` | `@weaveintel/plugins` | Manifest validation, registry, lifecycle hooks, installer |
| `tools-time.ts` | `@weaveintel/tools-time` | Time snapshot, formatting, timer/stopwatch state machines, tool schemas |
| `sqlite-e2e.ts` | `@weaveintel/skills` + `@weaveintel/memory` | SQLite-backed skills + memory (custom adapter pattern) |
| `models-reasoning-everywhere.ts` | `@weaveintel/core`, `@weaveintel/provider-anthropic`, `@weaveintel/provider-openai`, `@weaveintel/provider-google`, `@weaveintel/provider-registry`, `@weaveintel/provider-ollama`, `@weaveintel/provider-llamacpp` | One agent loop on every model family: the agent part of each profile as data, typed reasoning on each wire, signed reasoning replayed where each API needs it (Anthropic thinking before `tool_use`, OpenAI Responses encrypted items, Gemini thought signatures, Bedrock `reasoningContent`), inline `<think>` stripping, and the probe's agent cases |
| `skills-choose.ts` | `@weaveintel/skills` | `chooseSkill`: a chat message → skill / clarify / stay / none, one injected model call checked in code (invented ids refused, code-computed confidence, short-answer stay, safe fallback); router clarify/stay; `overlapProblems`; `runSkillChoosingCases` |
| `extraction-resolve.ts` | `@weaveintel/extraction` | Words into exact values: dates/times in an IANA zone (DST, Kolkata, Chatham), records via ports read as the person (RRF fusion, "my ..."), field choices, the `resolve_value` tool |
| `connect-forms.ts` | `@weaveintel/connect` (`./forms`) | One form model for every application (ServiceNow, Jira, SharePoint mappings as data), rules, MCP elicitation, lookup resolution, time-zone conversion, confirm-then-submit |
| `tools-actions.ts` | `@weaveintel/tools` (`./actions`) | Governed actions as tools: provider-safe names, catalogue rows as data, the caller's context to `dispatch`, an MCP manifest with scopes per risk tier served by `weaveMcpEndpoint` |
| `tools-search-provenance.ts` | `@weaveintel/tools` | Deferred tools behind `find_tools` (only allowed tools found, loaded for the next step); provenance guard refusing a write on an unseen `x-reference` id |
| `tools-browser-steps.ts` | `@weaveintel/tools-browser` (`./steps`) | UI steps as data: fields by label, typeahead pick, choices, submit, expected record number; host allowlist, step limit, no credential typing |
| `tools-browser-safety.ts` | `@weaveintel/tools-browser` + `@weaveintel/tools` (`./ui-safety`) | Browser tools under the shared safety hooks: allowed hosts with redirect hops checked, effects per tool, a confirm card, held clicks, credential references, untrusted pages |
| `tools-browser-person.ts` | `@weaveintel/tools-browser` | Browsing as the person: sessions owned per tenant+person, sign-in by the person in a live-view handoff, sealed sign-in state with expiry, cookies never shown to the model |
| `tools-computer.ts` | `@weaveintel/tools-computer` | Computer use in a plain `weaveAgent`: availability probe, allowed hosts, effects per action, confirm card, credential references, untrusted screenshots |
| `encryption.ts` | `@weaveintel/encryption` | LocalKmsProvider, key hierarchy, AEAD envelope, field-level encryption, blind index |
| `connect-operations.ts` | `@weaveintel/connect` | A connector as rows: query clauses (ServiceNow/JQL/OData), ADF encoding, allow-listed body merge, multipart + file answers, 1-based paging, rate-limit headers, replayed |
| `connect-signin.ts` | `@weaveintel/connect` | Sign-in: discovery (RFC 9728/8414), dynamic registration, PKCE, code exchange with `resource`; `jwt_bearer` and `mtls` credential kinds |
| `connect-identity.ts` | `@weaveintel/connect` (`./identity`) | Whose identity a call runs under: ordered ways (person's sign-in, impersonation of a verified mapping, the shared account narrowed by an access definition, the browser), no quiet fallback, `person` field source overriding model input, `ranAs` on the call |
| `connect-remote.ts` | `@weaveintel/connect` | Remote MCP tools and A2A agent skills (0.3 + 1.0) as pinned, replayable connector calls; drift refusal |
| `connect-sources.ts` | `@weaveintel/connect` (`./sources`) | Zero-copy tables over a query language: a pushdown dialect as data (JQL, ServiceNow encoded query, OData `$filter`, or a pack's own), typed literals, residual left to the caller, person-only reads, no short answers |
| `a2a-client-door.ts` | `@weaveintel/a2a` | `weaveA2AClient({ fetch, getHeaders })`: every call through your own door with a rotating credential; `getHeaders(url, ctx)` signs as the person, secrets scrubbed from errors |
| `a2a-remote-agent.ts` | `@weaveintel/a2a` | Hand a task to an agent in another system: `weaveRemoteAgentTool` (starts and returns `{ taskId, state }`, card skills in the description), `followRemoteTask` (stream or poll with backoff, timeout cancels remotely, `cancel()`), `input_required` → `answerRemoteTask`, results fenced as data and capped |
| `agents-a2a-worker-door.ts` | `@weaveintel/agents` | `weaveA2AWorker` with `bearerToken` (now sent) or `clientOptions: { fetch, getHeaders }` signing each call as the person |
| `agents-skill-session.ts` | `@weaveintel/agents` | `weaveSkillSession`: a skill run across requests — plan, `ask_person` (typed answer), a write held for confirmation (exact call + digest), run once on the tap; owner check; adaptive thinking passed through |
| `agents-any-model.ts` | `@weaveintel/agents` + `core`, `skills`, `extraction`, `routing` | One skill on any model: `adaptModelForAgent` (prompted tools with a schema-checked call and one repair, one call per step, structured fallback, reasoning replay, `<think>` stripping); a skill session with `profile` (tool budget via `deferTools`, planning by default); `skillSelectorFromModel` + `chooseSkill({ profile })` clarify instead of guess; `resolveValueTool({ profile })`; routing by `needs.agentic`; `structuredFallbackRequest` / `jsonFromText` |
| `agents-subagents.ts` | `@weaveintel/agents` | `weaveSubagentTool`: a lead hands bounded briefs (objective, output format, tools, limits) to read-only helpers in parallel; caps per call and per run refused in words; `modelFor` picks a cheaper tier; only tools marked read-only given (unmarked fail closed, `treatUnmarkedAsReadOnly` opt-in), `propose_write` proposals returned untouched; same caller's identity; answers fenced as data; `onEvent` |
| `agents-empty-reply.ts` | `@weaveintel/agents` | A run that called tools and replied with nothing is asked once for its answer (`emptyReplyRetries`, `emptyReplyPrompt`, `DEFAULT_EMPTY_REPLY_PROMPT`; the empty turn is not kept; never on the last step); a supervisor's `think` tool keeps its notes private and no longer echoes them |

Run any file with:

```bash
npx tsx examples/packages/<file>.ts
```

---

## `examples/use-cases/` — End-to-end scenario examples

These examples wire multiple packages together around a realistic use case.
They are still fully in-memory (no API keys, no external services) but show
how the packages compose.

| File | Use case | Packages used |
|------|----------|---------------|
| `research-assistant.ts` | AI research assistant with memory, routing, and caching | `@weaveintel/memory` · `@weaveintel/routing` · `@weaveintel/skills` · `@weaveintel/resilience` |
| `content-moderation.ts` | Content moderation pipeline with guardrails and artifacts | `@weaveintel/guardrails` · `@weaveintel/redaction` · `@weaveintel/artifacts` · `@weaveintel/observability` |
| `multi-tenant-saas.ts` | Multi-tenant platform with encryption, tenancy, and cost control | `@weaveintel/encryption` · `@weaveintel/tenancy` · `@weaveintel/cost-governor` |

Run any file with:

```bash
npx tsx examples/use-cases/<file>.ts
```

---

## `examples/with-llm/` — Real LLM examples

These examples connect to a real LLM (Anthropic Claude by default). They require
an API key in `ANTHROPIC_API_KEY` and make live API calls.

| File | What it demonstrates |
|------|----------------------|
| `anthropic-agent.ts` | Claude agent with tools, memory, routing, and resilience |

Set your key and run:

```bash
export ANTHROPIC_API_KEY=sk-ant-...
npx tsx examples/with-llm/anthropic-agent.ts
```

---

## Legacy numbered files

The flat `*.ts` files at the root of `examples/` are retained for backward
compatibility. The `examples/packages/` files supersede them with better
organization, comments, and stub annotations.
