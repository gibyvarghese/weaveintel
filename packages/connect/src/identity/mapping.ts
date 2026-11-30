/**
 * Identity mapping: which user in the other application IS this person. Kept as a verified row, found once from a
 * claim the identity provider vouched for (a verified email, an employee id), never guessed per call and never taken
 * from a model's input. No mapping means no impersonated call.
 */
import type { ConnectRefusal } from '../types.js'
import { refusal } from '../types.js'

/** The person's user in the other application, as the host keeps it. */
export interface IdentityMapping {
  /** The remote user's id (what an assertion or an act-as header names). */
  readonly remoteUserId: string
  /** The remote login name, when the application names users that way. */
  readonly remoteLogin?: string | undefined
  /** Matched from a verified identity-provider claim. An unverified row is never used. */
  readonly verified: boolean
  /** The claim it was matched on, for the audit (`email`, `employee_id`, …). */
  readonly sourceClaim: string
  /** The remote user holds an administrator or other privileged role: never impersonated. */
  readonly privileged?: boolean | undefined
}

/** Where the host keeps mappings, per tenant, person and connection. */
export interface IdentityMappingPort {
  find(who: { readonly tenantId: string; readonly personId: string; readonly connectionId: string }): Promise<IdentityMapping | undefined>
}

/** A user the host found in the other application while making a mapping. */
export interface RemoteUserCandidate {
  readonly id: string
  readonly login?: string | undefined
  readonly email?: string | undefined
  /** Other fields the match may use (an employee number, …). */
  readonly attributes?: Readonly<Record<string, string>> | undefined
  /** The remote user's roles, to recognise a privileged account. */
  readonly roles?: readonly string[] | undefined
  /** An inactive or locked user is never mapped. Absent: active. */
  readonly active?: boolean | undefined
}

/**
 * How to match: by the identity provider's VERIFIED email (`email_verified` must be true), or by another claim the
 * provider asserts (an employee id) against a field of the remote user.
 */
export type MappingRule =
  | { readonly by: 'email' }
  | { readonly by: 'claim'; readonly claim: string; readonly remoteField: string }

/**
 * Verify which remote user is this person, from the identity provider's claims (taken from a validated token, never
 * from a message) and the users the host looked up. Exactly one active match is a mapping; none or several is not.
 * @param input.privilegedRoles Remote roles that make a user privileged (case-insensitive): such a mapping is marked
 *   `privileged` and is never impersonated.
 */
export function verifyIdentityMapping(input: {
  readonly claims: Readonly<Record<string, unknown>>
  readonly candidates: readonly RemoteUserCandidate[]
  readonly rule: MappingRule
  readonly privilegedRoles?: readonly string[] | undefined
}): { readonly ok: true; readonly mapping: IdentityMapping } | ConnectRefusal {
  const { claims, rule } = input
  let wanted: string
  let matches: (c: RemoteUserCandidate) => boolean
  if (rule.by === 'email') {
    const email = claims['email']
    if (claims['email_verified'] !== true) return refusal('CLAIM_NOT_VERIFIED', 'The identity provider has not verified this person’s email, so it can’t be used to find their account.')
    if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(email.trim())) return refusal('NO_CLAIM', 'The identity provider gave no email for this person.')
    wanted = email.trim().toLowerCase()
    matches = (c) => (c.email ?? '').trim().toLowerCase() === wanted
  } else {
    const value = claims[rule.claim]
    if (typeof value !== 'string' && typeof value !== 'number') return refusal('NO_CLAIM', 'The identity provider gave no value to find this person’s account by.')
    wanted = String(value).trim()
    if (wanted === '') return refusal('NO_CLAIM', 'The identity provider gave no value to find this person’s account by.')
    matches = (c) => (c.attributes?.[rule.remoteField] ?? '').trim() === wanted
  }
  const found = input.candidates.filter((c) => c.active !== false && c.id !== '' && matches(c))
  if (found.length === 0) return refusal('NO_MATCH', 'No account in the other application matches this person.')
  if (found.length > 1) return refusal('AMBIGUOUS_MATCH', 'More than one account in the other application matches this person, so none was chosen.')
  const user = found[0]!
  const privileged = new Set((input.privilegedRoles ?? []).map((r) => r.toLowerCase()))
  const isPrivileged = (user.roles ?? []).some((r) => privileged.has(r.toLowerCase()))
  return {
    ok: true,
    mapping: {
      remoteUserId: user.id,
      ...(user.login === undefined || user.login === '' ? {} : { remoteLogin: user.login }),
      verified: true,
      sourceClaim: rule.by === 'email' ? 'email' : rule.claim,
      ...(isPrivileged ? { privileged: true } : {}),
    },
  }
}
