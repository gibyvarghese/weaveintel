// SPDX-License-Identifier: MIT
/**
 * @weaveintel/connect/credentials — credential kinds, their appliers, and the single-flight token cache.
 */
export { CREDENTIAL_KINDS, HMAC_PROFILES, PERSON_KINDS, isCredentialKind, isPersonKind, settingOf, type CredentialKindDefinition, type CredentialKindKey, type HmacProfile, type PersonCredentialKind, type SettingPart } from './catalogue.js'
export { personTokenCacheKey, signAssertionWith, type AssertionSigner, type PersonCredentialPorts, type PersonOnCall, type PersonTokenKey, type PersonTokenRecord, type PersonTokenVault, type SamlAssertionSource, type SignerSource, type SubjectTokenSource } from './person.js'
export { applyCredential, redactRequest, type ApplyContext, type ApplyResult, type CredentialMaterial } from './apply.js'
export { createTokenCache, type FetchedToken, type TokenCache } from './token-cache.js'
export { signHmac, standardWebhooksKey } from './hmac.js'
export { requestToken, signJwtAssertion, type IssuedToken, type TokenGrant, type TokenRequestContext, type TokenResult } from './token.js'
export { buildAuthorizationUrl, createPkcePair, createSignInState, discoverAuthorizationServer, registerClient, type AuthorizationServer, type PkcePair } from './signin.js'
