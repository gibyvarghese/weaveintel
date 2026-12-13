# @weaveintel/connect

Building blocks for prepackaged connections to outside applications, where a connector is **data** (operations,
mappings, credential kinds) run by a small amount of generic, tested code.

| Subpath | What it gives |
|---|---|
| `@weaveintel/connect` | Shared words: wire request, the `Send` function a host supplies, the closed list of outcomes |
| `@weaveintel/connect/credentials` | Credential kinds and their appliers (attach a key, sign, fetch or refresh a token, JWT bearer, mutual TLS), a single-flight token cache, and sign-in helpers (PKCE, discovery, dynamic client registration) |
| `@weaveintel/connect/runner` | The generic operation runner: builds a request from mapping rows (JSON, form, multipart, binary, text bodies; query clauses; encodings such as ADF; allow-listed merges), follows paging, maps the answer (JSON, text, file references) through declared outputs, normalises errors and reports rate limits |
| `@weaveintel/connect/inbound` | Verifier presets for inbound deliveries (HMAC header, timestamped HMAC, shared basic) and a replay cache |
| `@weaveintel/connect/replay` | Record-and-replay exchanges for tests, with secret and personal-data scrubbing; recording a sandbox (`createRecordingSend`) only with `CONNECT_RECORD=1` |
| `@weaveintel/connect/identity` | Whose identity a call runs under: the ordered ways a connection lists, `resolveCallIdentity`, identity-mapping verification, access definitions for the shared account, and the per-person credential ports |
| `@weaveintel/connect/remote` | Remote MCP tools and A2A agent skills (0.3 and 1.0) as connector calls: pinned by fingerprint, drift refused before sending, same mapping rows and replay kit |
| `@weaveintel/connect/sources` | Source adapters on the runner: OData (`$select`, `$filter` from typed inputs, `$top`, page size, `@odata.nextLink` paging); REST is the runner itself; `createQueryLanguageSource`: zero-copy tables whose filter is compiled from schemaWeave's condition tree with a pushdown dialect described as data (`JQL_DIALECT`, `SERVICENOW_DIALECT`, `ODATA_DIALECT`, or a pack's own checked by `checkDialect`), values as typed literals, the rest returned as `residual`, `readsAs: 'person'` never run under a shared account |

**The network is always the caller's.** Nothing here opens a socket or calls `fetch`; a host passes a `Send` that
goes through its own outbound door. **No expressions**: every transform, paging style, verifier and signing profile
is a closed, named list.

## Whose identity a call runs under (`./identity`)

A connection lists, **in order, as rows**, the ways it can call (`ConnectionWay`):

| Way | Credential | What the other application sees |
|---|---|---|
| `person_sign_in` | `oauth_person` (each person's sealed refresh token, from a `PersonTokenVault`) or `oauth_token_exchange` (RFC 8693, or the on-behalf-of variant, from a `SubjectTokenSource`) | The person, with all its own rules |
| `impersonation` | `oauth_jwt_bearer` / `oauth_saml_bearer` (assertion subject = the mapped user; signed by an `AssertionSigner` port or minted by a `SamlAssertionSource`), or any account credential plus an `ImpersonationRecipe` (`header`, `pre_call`) | The person's verified mapped user; both identities on the record |
| `shared_filtered` | Any non-person kind | The connection's own account; **code** narrows every call with the tool's `AccessDefinition` |
| `browser_as_person` | None here | The person, signed in to a sandboxed browser (driven by `@weaveintel/tools-browser`) |

`resolveCallIdentity({ connectionId, ways, toolGroup, spec, person, accessDefinition, ports, send, cache })` picks
the first way that works for this person and returns `{ way, credential, ranAs }`, or a typed refusal:
`needs_connect` (show "Connect your account" or "sign in again"), `no_mapping`, `not_allowed_under_shared`, `no_way`.

The rules are code, not configuration:
- The person comes from the caller's session, never from model input.
- From the person's sign-in to impersonation is allowed (the same person). **No quiet fallback to the shared account**:
  once a way that acts as the person could not, `shared_filtered` is not used for that call. A tenant that wants a
  group served by the shared account lists that way first, for that group.
- `shared_filtered` runs only for the tool groups it lists, only with an access definition, and writes only for groups
  in `writesAcceptedFor` (an administrator accepted the risk once, at setup).
- Impersonation needs a verified `IdentityMapping` (see `verifyIdentityMapping`: a verified email or another
  identity-provider claim, exactly one active match) and never acts as a `privileged` remote user.
- Read or write comes from the operation's declared `effect` (`reads` / `writes` / `sends`; a search sent as POST is
  a read); with none declared, any method but GET is a write. The resolver and `runOperationAs` use the same rule
  (`operationKind`), and a write never runs under a way chosen for a read.
- In the encoded-query dialect, values are refused rather than escaped: a person's filter value may not hold `^`,
  `,`, `@`, `=` or a control character, and the request's own values joined with a filter may not hold `^` or a
  control character (`UNSAFE_FILTER_VALUE`). Mapped ids and group ids are opaque ids, so this costs nothing.
- Per-person tokens are cached per tenant, connection, person and audience; no token is ever in a refusal, a result,
  a URL or `ranAs`.

`runOperationAs(run, identity, { person, accessDefinition })` runs an operation under the chosen way. Under the shared
account the access definition is applied (`applyAccessDefinition`): its filter template is joined with AND into the
request's own query clauses, written with the query language's escaping (built in for each runner dialect, or a host
`FilterLanguage`); results are checked in code with no count or hint of what was removed; and its `submit` values
(for example `body:requested_for` ← `{mappedId}`) are set by code. The mapping source `person` (`from: 'person'`) does
the same in any operation's rows: written last, it replaces whatever an input wrote to that target, and an unknown
value refuses the request. Every `RunResult` carries the `ranAs` it was given.

## Examples

- [`examples/packages/connect-operations.ts`](../../examples/packages/connect-operations.ts): a connector as rows, run against a recording.
- [`examples/packages/connect-signin.ts`](../../examples/packages/connect-signin.ts): discovery, registration, PKCE, JWT bearer, mutual TLS.
- [`examples/packages/connect-identity.ts`](../../examples/packages/connect-identity.ts): the ordered ways, a verified mapping, an access definition, `ranAs`.
- [`examples/packages/connect-remote.ts`](../../examples/packages/connect-remote.ts): pinned MCP tools and A2A agents.
