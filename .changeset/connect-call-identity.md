---
'@weaveintel/connect': minor
---

Whose identity a call to another application runs under.

- New subpath `@weaveintel/connect/identity`: `resolveCallIdentity` over a connection's ordered ways
  (`person_sign_in`, `impersonation`, `shared_filtered`, `browser_as_person`) with typed refusals (`needs_connect`,
  `no_mapping`, `not_allowed_under_shared`, `no_way`); no quiet fallback to the shared account; the shared account only
  for listed tool groups, with an access definition, and writes only where accepted; never impersonating a privileged
  mapping. `runOperationAs`, `checkConnectionWays`, impersonation recipes as data (`assertion_subject`, `header`,
  `pre_call`), `IdentityMappingPort` and `verifyIdentityMapping`.
- New per-person credential kinds: `oauth_person` (a `PersonTokenVault` per tenant, person and connection; rotation
  stored before use; an ended sign-in deletes the token and asks to connect again), `oauth_token_exchange` (RFC 8693,
  and the on-behalf-of variant), `oauth_jwt_bearer` (an `AssertionSigner` key-service port; no private key in the
  library) and `oauth_saml_bearer` (RFC 7522, from a `SamlAssertionSource`). `ApplyContext.person`; tokens cached per
  tenant, connection, person and audience. `requestToken` gains the `token_exchange`, `signed_assertion` and
  `saml2_bearer` grants.
- Runner: access definitions (`applyAccessDefinition`, `FILTER_LANGUAGES`, pluggable `FilterLanguage`): a filter
  template ANDed into the request's own query clauses with the language's escaping, result checks with no count, and
  code-set submit values. A mapping source `person` (`PersonScope`) written after every other row. `RunInput.person`,
  `RunInput.access`, `RunInput.ranAs`; `RunResult.ranAs`. Types `RanAs`, `CallWay`, `CALL_WAYS`.
- `OperationSpec.effect` (`reads` | `writes` | `sends`, `OPERATION_EFFECTS`) and `operationKind`: read or write from
  the declared effect, else non-GET is a write; the resolver (`spec`) and `runOperationAs` agree, and a write never
  runs under a way chosen for a read (`RESOLVED_FOR_READ`).
- Encoded-query access filters refuse values carrying query syntax (`UNSAFE_FILTER_VALUE`) instead of escaping them.
