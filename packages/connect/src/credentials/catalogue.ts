/**
 * The credential kinds this package can apply: a CLOSED list (FRAMEWORK 2.1). A host offers a kind only when it is
 * here; a pack chooses among these; a workspace cannot add one. Each kind names its secret parts (sealed by the host,
 * never read back) and its setting parts (plain, shown, prefilled by a template).
 *
 * PER-PERSON kinds (`oauth_person`, `oauth_token_exchange`, `oauth_jwt_bearer`, `oauth_saml_bearer`) never hold a
 * person's token in the connection: the person's refresh token, identity-provider token, signing key or SAML
 * assertion comes from a host port (`@weaveintel/connect/identity`), keyed by tenant, person and connection. They are
 * applied only with a person on the call ({@link PERSON_KINDS}).
 *
 * Kinds not yet built (FRAMEWORK 2.2 lists them): api_key_set, oauth_device, oauth_fapi, dpop_key, client_certificate, keystore, ws_trust_sts, aws_keys,
 * aws_assume_role, aws_web_identity, gcp_service_account_key, workload_identity, private_key, oauth1_signed, ssh_key,
 * pgp_keys, kerberos_keytab, jwt_signing_key, signing_secret (inbound, see ../inbound), inbound_oidc, db_iam_token,
 * connection_string. Each arrives as a release of this file plus its applier and golden tests.
 */

/** A setting part: its name, the value used when nothing is set, and (for a closed choice) the allowed values. */
export interface SettingPart {
  readonly name: string
  readonly label: string
  readonly default?: string | undefined
  readonly choices?: readonly string[] | undefined
  /** Must be filled before the credential can be used. */
  readonly required?: boolean | undefined
}

/** One kind: its secret and setting parts, and whether it fetches tokens (so it needs `send` and the cache). */
export interface CredentialKindDefinition {
  readonly label: string
  readonly secretParts: readonly string[]
  readonly settingParts: readonly SettingPart[]
  readonly fetchesTokens: boolean
}

/** The HMAC recipes outbound signing may use (closed; the inbound verifiers mirror them). */
export const HMAC_PROFILES = ['body_sha256_hex', 'body_sha256_base64', 'timestamp_body_sha256_hex', 'standard_webhooks_v1'] as const
/** One HMAC recipe. */
export type HmacProfile = (typeof HMAC_PROFILES)[number]

/** The catalogue. */
export const CREDENTIAL_KINDS = {
  none: { label: 'No credential', secretParts: [], settingParts: [], fetchesTokens: false },
  api_key: {
    label: 'API key', secretParts: ['api_key'], fetchesTokens: false,
    settingParts: [
      { name: 'placement', label: 'Sent in the', default: 'header', choices: ['header', 'query', 'cookie'] },
      { name: 'name', label: 'Header or parameter name', default: 'x-api-key' },
      { name: 'prefix', label: 'Written before the key', default: '' },
    ],
  },
  bearer_token: { label: 'Token', secretParts: ['token'], fetchesTokens: false, settingParts: [{ name: 'prefix', label: 'Written before the token', default: 'Bearer' }] },
  basic: { label: 'User name and password', secretParts: ['password'], fetchesTokens: false, settingParts: [{ name: 'username', label: 'User name', required: true }] },
  oauth_client: {
    label: 'OAuth client (client credentials)', secretParts: ['client_secret'], fetchesTokens: true,
    settingParts: [
      { name: 'client_id', label: 'Client id', required: true },
      { name: 'token_url', label: 'Token address', required: true },
      { name: 'scope', label: 'Scopes', default: '' },
      { name: 'audience', label: 'Audience', default: '' },
      { name: 'client_auth', label: 'Client sends its secret', default: 'client_secret_basic', choices: ['client_secret_basic', 'client_secret_post'] },
    ],
  },
  oauth_refresh: {
    label: 'OAuth sign-in by an administrator (refresh token)', secretParts: ['client_secret', 'refresh_token'], fetchesTokens: true,
    settingParts: [
      { name: 'client_id', label: 'Client id', required: true },
      { name: 'token_url', label: 'Token address', required: true },
      { name: 'scope', label: 'Scopes', default: '' },
      { name: 'client_auth', label: 'Client sends its secret', default: 'client_secret_basic', choices: ['client_secret_basic', 'client_secret_post'] },
      // Sign-in (authorization code) settings: where a person is sent to sign in, PKCE, and the resource the token is
      // for (RFC 8707; MCP servers require it). Read by `@weaveintel/connect/credentials` sign-in helpers.
      { name: 'authorize_url', label: 'Sign-in address', default: '' },
      { name: 'pkce', label: 'Proof key (PKCE)', default: 'S256', choices: ['S256', 'none'] },
      { name: 'resource', label: 'Resource the token is for', default: '' },
    ],
  },
  jwt_bearer: {
    label: 'OAuth with a signed assertion (JWT bearer)', secretParts: ['private_key', 'client_secret'], fetchesTokens: true,
    settingParts: [
      { name: 'client_id', label: 'Client id', required: true },
      { name: 'token_url', label: 'Token address', required: true },
      { name: 'subject', label: 'Acts as (subject)', default: '' },
      { name: 'issuer', label: 'Issuer (defaults to the client id)', default: '' },
      { name: 'audience', label: 'Audience (defaults to the token address)', default: '' },
      { name: 'scope', label: 'Scopes', default: '' },
      { name: 'algorithm', label: 'Signing algorithm', default: 'RS256', choices: ['RS256', 'ES256'] },
      { name: 'key_id', label: 'Key id', default: '' },
      { name: 'client_auth', label: 'Client sends its secret', default: 'client_secret_post', choices: ['client_secret_basic', 'client_secret_post'] },
    ],
  },
  oauth_person: {
    label: 'Each person connects their own account (OAuth sign-in per person)', secretParts: ['client_secret'], fetchesTokens: true,
    settingParts: [
      { name: 'client_id', label: 'Client id', required: true },
      { name: 'token_url', label: 'Token address', required: true },
      { name: 'scope', label: 'Scopes', default: '' },
      { name: 'client_auth', label: 'Client sends its secret', default: 'client_secret_basic', choices: ['client_secret_basic', 'client_secret_post'] },
      { name: 'authorize_url', label: 'Sign-in address', default: '' },
      { name: 'pkce', label: 'Proof key (PKCE)', default: 'S256', choices: ['S256', 'none'] },
      { name: 'resource', label: 'Resource the token is for', default: '' },
    ],
  },
  oauth_token_exchange: {
    label: 'The person’s own sign-in, exchanged (token exchange or on-behalf-of)', secretParts: ['client_secret'], fetchesTokens: true,
    settingParts: [
      { name: 'client_id', label: 'Client id', required: true },
      { name: 'token_url', label: 'Token address', required: true },
      // `rfc8693`: urn:ietf:params:oauth:grant-type:token-exchange. `on_behalf_of`: the JWT-bearer grant with
      // requested_token_use=on_behalf_of, as some identity providers implement delegation.
      { name: 'variant', label: 'Exchange style', default: 'rfc8693', choices: ['rfc8693', 'on_behalf_of'] },
      { name: 'audience', label: 'Audience', default: '' },
      { name: 'scope', label: 'Scopes', default: '' },
      { name: 'resource', label: 'Resource the token is for', default: '' },
      { name: 'subject_token_type', label: 'The person’s token is a', default: 'urn:ietf:params:oauth:token-type:access_token', choices: ['urn:ietf:params:oauth:token-type:access_token', 'urn:ietf:params:oauth:token-type:id_token', 'urn:ietf:params:oauth:token-type:jwt', 'urn:ietf:params:oauth:token-type:saml2'] },
      { name: 'requested_token_type', label: 'Ask for a', default: '' },
      { name: 'client_auth', label: 'Client sends its secret', default: 'client_secret_basic', choices: ['client_secret_basic', 'client_secret_post'] },
    ],
  },
  oauth_jwt_bearer: {
    label: 'A trusted account acting as a named user (signed JWT assertion)', secretParts: ['client_secret'], fetchesTokens: true,
    settingParts: [
      { name: 'client_id', label: 'Client id', required: true },
      { name: 'token_url', label: 'Token address', required: true },
      // The signing key lives in the host's key service; the library sees only a signer for this reference.
      { name: 'key_ref', label: 'Signing key (reference in the key service)', required: true },
      { name: 'issuer', label: 'Issuer (defaults to the client id)', default: '' },
      { name: 'audience', label: 'Audience (defaults to the token address)', default: '' },
      { name: 'scope', label: 'Scopes', default: '' },
      { name: 'scope_in_assertion', label: 'Scopes go inside the assertion', default: 'no', choices: ['no', 'yes'] },
      { name: 'client_auth', label: 'Client sends its secret', default: 'client_secret_post', choices: ['client_secret_basic', 'client_secret_post'] },
    ],
  },
  oauth_saml_bearer: {
    label: 'A trusted account acting as a named user (SAML assertion)', secretParts: ['client_secret'], fetchesTokens: true,
    settingParts: [
      { name: 'client_id', label: 'Client id', required: true },
      { name: 'token_url', label: 'Token address', required: true },
      { name: 'audience', label: 'Audience (defaults to the token address)', default: '' },
      { name: 'scope', label: 'Scopes', default: '' },
      { name: 'client_auth', label: 'Client sends its secret', default: 'client_secret_post', choices: ['client_secret_basic', 'client_secret_post'] },
    ],
  },
  mtls: {
    label: 'Client certificate (mutual TLS)', secretParts: ['client_key'], fetchesTokens: false,
    settingParts: [
      { name: 'client_cert', label: 'Client certificate (PEM)', required: true },
      { name: 'ca', label: 'Trusted issuer certificate (PEM), when the service uses its own', default: '' },
    ],
  },
  hmac_signing: {
    label: 'Signed with a shared secret (HMAC)', secretParts: ['secret'], fetchesTokens: false,
    settingParts: [
      { name: 'canonical_profile', label: 'Signing recipe', default: 'timestamp_body_sha256_hex', choices: [...HMAC_PROFILES] },
      { name: 'signature_header', label: 'Signature header', default: 'x-signature' },
      { name: 'timestamp_header', label: 'Timestamp header', default: 'x-signature-timestamp' },
      { name: 'prefix', label: 'Written before the signature', default: '' },
      { name: 'key_id', label: 'Key id', default: '' },
      { name: 'key_id_header', label: 'Key id header', default: '' },
    ],
  },
} as const satisfies Record<string, CredentialKindDefinition>

/** A kind this package can apply. */
export type CredentialKindKey = keyof typeof CREDENTIAL_KINDS

/** The kinds that act for ONE person: applied only with a person on the call, cached per tenant and person. */
export const PERSON_KINDS = ['oauth_person', 'oauth_token_exchange', 'oauth_jwt_bearer', 'oauth_saml_bearer'] as const
/** One per-person kind. */
export type PersonCredentialKind = (typeof PERSON_KINDS)[number]
/** Whether a kind acts for one person. */
export function isPersonKind(kind: string): kind is PersonCredentialKind {
  return (PERSON_KINDS as readonly string[]).includes(kind)
}

/** Whether a value names a kind in the catalogue. */
export function isCredentialKind(v: unknown): v is CredentialKindKey {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(CREDENTIAL_KINDS, v)
}

/** A setting's value: what is set, else the kind's default, else empty. */
export function settingOf(kind: CredentialKindKey, settings: Readonly<Record<string, string>>, name: string): string {
  const set = settings[name]
  if (set !== undefined && set !== '') return set
  const part = (CREDENTIAL_KINDS[kind].settingParts as readonly SettingPart[]).find((p) => p.name === name)
  return part?.default ?? ''
}
