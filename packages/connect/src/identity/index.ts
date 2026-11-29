// SPDX-License-Identifier: MIT
/**
 * @weaveintel/connect/identity — whose identity a call to another application runs under.
 *
 * The ordered ways a connection lists (the person's own sign-in, impersonation of a verified mapped user, the
 * connection's own account narrowed in code, the browser as the person), the resolver that picks one for a person,
 * identity-mapping verification, access definitions, and the per-person credential ports.
 */
export { CALL_IDENTITY_REFUSALS, checkConnectionWays, resolveCallIdentity, runOperationAs, type CallIdentity, type CallIdentityRefusal, type CallIdentityRefusalKind, type ConnectionWay, type IdentityPorts, type ImpersonationRecipe, type ResolveCallIdentityInput, type WayTried } from './resolve.js'
export { verifyIdentityMapping, type IdentityMapping, type IdentityMappingPort, type MappingRule, type RemoteUserCandidate } from './mapping.js'
export { FILTER_LANGUAGES, applyAccessDefinition, checkAccessDefinition, narrowOutputs, passesResultCheck, type AccessCondition, type AccessDefinition, type AccessFilter, type AppliedAccess, type BoundResultCheck, type FilterLanguage, type ResultCondition } from '../runner/access.js'
export type { PersonScope } from '../runner/spec.js'
export { personTokenCacheKey, type AssertionSigner, type PersonCredentialPorts, type PersonOnCall, type PersonTokenKey, type PersonTokenRecord, type PersonTokenVault, type SamlAssertionSource, type SignerSource, type SubjectTokenSource } from '../credentials/person.js'
export { CALL_WAYS, type CallWay, type RanAs } from '../types.js'
