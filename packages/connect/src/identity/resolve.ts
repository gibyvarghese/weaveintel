/**
 * Whose identity a call runs under: the ordered WAYS a connection lists (rows), and the resolver that picks the first
 * that works for THIS person.
 *
 * THE RULES (code, not configuration)
 *  - The person comes from the caller's session (`person`), never from a model's input.
 *  - Ways are tried in the order listed. From the person's own sign-in to impersonation is allowed (the same person).
 *  - The connection's own account (`shared_filtered`) is used only where that way lists the tool group, only with an
 *    access definition for the tool, writes only where an administrator accepted the risk for the group, and NEVER
 *    after an earlier way that acts as the person could not (the person must connect, or has no mapping): no quiet
 *    fallback to the shared account. A tenant that wants a group served by the shared account lists that way first.
 *  - Impersonation needs a verified identity mapping, and never acts as a privileged remote user.
 *  - The result says which way ran (`ranAs`, both identities for impersonation), never a token.
 */
import { applyCredential, type ApplyResult, type CredentialMaterial } from '../credentials/apply.js'
import { isPersonKind } from '../credentials/catalogue.js'
import { obtainPersonToken, type PersonCredentialPorts, type PersonOnCall } from '../credentials/person.js'
import type { TokenCache } from '../credentials/token-cache.js'
import { applyAccessDefinition, type AccessDefinition, type FilterLanguage } from '../runner/access.js'
import { getAt } from '../runner/paths.js'
import { runOperation, type RunInput, type RunResult } from '../runner/run.js'
import { operationKind, type OperationSpec, type PersonScope } from '../runner/spec.js'
import type { CallWay, ConnectRefusal, Json, RanAs, Send, WireRequest } from '../types.js'
import { CALL_WAYS, refusal } from '../types.js'
import type { IdentityMapping, IdentityMappingPort } from './mapping.js'

/**
 * How an impersonating account names the user it acts as (data; a pack declares it, no application name in code):
 *  - `assertion_subject`: the signed JWT or SAML assertion's subject is the mapped user (`oauth_jwt_bearer`,
 *    `oauth_saml_bearer`; also domain-wide delegation, where the subject is the user's email as login);
 *  - `header`: the account's own credential, plus a header naming the user (`value` may hold `{remoteUserId}` and
 *    `{remoteLogin}`);
 *  - `pre_call`: the account first asks for a session as the user (one request, its body leaves may be exactly
 *    `{remoteUserId}` or `{remoteLogin}`), and the token found at `tokenPath` is sent in `header`.
 */
export type ImpersonationRecipe =
  | { readonly style: 'assertion_subject'; readonly subject: 'remote_user_id' | 'remote_login' }
  | { readonly style: 'header'; readonly header: string; readonly value: string }
  | {
      readonly style: 'pre_call'
      readonly method: 'GET' | 'POST'
      readonly url: string
      readonly body?: Json | undefined
      readonly tokenPath: string
      readonly header: string
      readonly prefix?: string | undefined
      /** How long the session is reused. Default 300 seconds. */
      readonly lifetimeSeconds?: number | undefined
    }

/** One way a connection supports, as a row. Order is preference. */
export interface ConnectionWay {
  readonly way: CallWay
  /** The host's reference to this way's credential, opened by `ports.credentials`. Not used by `browser_as_person`. */
  readonly credentialRef?: string | undefined
  /** How the account is named on the call record (`viaAccount`), never a secret. Default: the credential reference. */
  readonly accountLabel?: string | undefined
  /** `impersonation` only. */
  readonly recipe?: ImpersonationRecipe | undefined
  /** Tool groups this way serves. Required for `shared_filtered`; absent elsewhere means every group. */
  readonly toolGroups?: readonly string[] | undefined
  /** `shared_filtered` only: groups whose writes an administrator accepted under the shared account (configuration). */
  readonly writesAcceptedFor?: readonly string[] | undefined
}

/** Everything the resolver may ask the host for. */
export interface IdentityPorts extends PersonCredentialPorts {
  /** Open a way's credential (the host unseals it); undefined when there is none. */
  readonly credentials: (ref: string) => Promise<CredentialMaterial | undefined>
  readonly mappings?: IdentityMappingPort | undefined
}

/** What the resolver needs for one call. */
export interface ResolveCallIdentityInput {
  readonly connectionId: string
  readonly ways: readonly ConnectionWay[]
  readonly toolGroup: string
  /**
   * The operation the call will run: read or write is taken from its declared `effect` (a POST search can be a read),
   * else any method but GET is a write. Prefer this to `operation`; `runOperationAs` checks the same way.
   */
  readonly spec?: Pick<OperationSpec, 'method' | 'effect'> | undefined
  /**
   * Read or write, when no `spec` is given. When both are given and disagree, `write` wins; when neither is, the call
   * is a write (fail closed).
   */
  readonly operation?: 'read' | 'write' | undefined
  /** From the caller's session (the dispatch envelope's actor), never from model input. */
  readonly person: { readonly tenantId: string; readonly personId: string }
  /** The tool's access definition, when it has one (the shared account needs one). */
  readonly accessDefinition?: AccessDefinition | undefined
  readonly ports: IdentityPorts
  readonly send: Send
  readonly cache: TokenCache
  readonly now?: (() => Date) | undefined
}

/** The typed refusals, most actionable first. */
export const CALL_IDENTITY_REFUSALS = ['needs_connect', 'no_mapping', 'not_allowed_under_shared', 'no_way'] as const
/** One refusal. */
export type CallIdentityRefusalKind = (typeof CALL_IDENTITY_REFUSALS)[number]

/** One way that was tried and why it was not used (for the audit and "Why?"; never a secret). */
export interface WayTried {
  readonly way: CallWay
  readonly reason: string
}

/** The chosen way. `credential` puts it on each request (absent for the browser, which another part drives). */
export interface CallIdentity {
  readonly ok: true
  readonly way: CallWay
  readonly ranAs: RanAs
  readonly credential?: ((request: WireRequest) => Promise<ApplyResult>) | undefined
  readonly remoteUser?: { readonly id: string; readonly login?: string | undefined } | undefined
  readonly tried: readonly WayTried[]
  /** What the way was chosen for. `runOperationAs` refuses to run a write under a way chosen for a read. */
  readonly operation: 'read' | 'write'
}

/** No way works for this person, and why. `needs_connect` means show "Connect your account" (or sign in again). */
export interface CallIdentityRefusal {
  readonly ok: false
  readonly refusal: CallIdentityRefusalKind
  readonly reason: string
  readonly sentence: string
  readonly connectionId: string
  readonly tried: readonly WayTried[]
}

const SENTENCES: Readonly<Record<string, string>> = {
  connect: 'Connect your account to continue. Nothing was sent.',
  sign_in_again: 'Your sign-in has ended. Sign in again to continue. Nothing was sent.',
  no_mapping: 'Your account in that application has not been linked yet, so nothing was sent.',
  unverified: 'Your account in that application has not been verified yet, so nothing was sent.',
  privileged: 'Your account in that application has administrator rights, so the platform will not act as it. Nothing was sent.',
  group_not_listed: 'This can only run as you, and no way to do that is set up. Nothing was sent.',
  write_not_accepted: 'This change can only be made as you, and no way to do that is set up. Nothing was sent.',
  no_access_definition: 'This can only run as you, and no way to do that is set up. Nothing was sent.',
  no_way: 'No way to reach that application is set up for you. Nothing was sent.',
}

const RANK: Readonly<Record<CallIdentityRefusalKind, number>> = { needs_connect: 0, no_mapping: 1, not_allowed_under_shared: 2, no_way: 3 }

/** Problems with a connection's ways (checked when the rows are saved, and again before each resolve). */
export function checkConnectionWays(ways: readonly ConnectionWay[]): readonly string[] {
  const problems: string[] = []
  ways.forEach((w, i) => {
    const at = `Way ${String(i + 1)} (${String(w.way)})`
    if (!(CALL_WAYS as readonly string[]).includes(w.way)) { problems.push(`${at} is not a way the platform knows.`); return }
    if (w.way !== 'browser_as_person' && (w.credentialRef === undefined || w.credentialRef === '')) problems.push(`${at} names no credential.`)
    if (w.way === 'impersonation') {
      if (w.recipe === undefined) problems.push(`${at} does not say how the user is named.`)
      else if (w.recipe.style === 'header' && !/^[A-Za-z0-9-]+$/.test(w.recipe.header)) problems.push(`${at} names a header that is not a header name.`)
      else if (w.recipe.style === 'pre_call') {
        if (!/^[A-Za-z0-9-]+$/.test(w.recipe.header)) problems.push(`${at} names a header that is not a header name.`)
        try { if (new URL(w.recipe.url).protocol !== 'https:') problems.push(`${at} asks for a session over an address that is not secure (https).`) } catch { problems.push(`${at} asks for a session at something that is not a web address.`) }
      }
    } else if (w.recipe !== undefined) problems.push(`${at} has an impersonation recipe, which only impersonation uses.`)
    if (w.way === 'shared_filtered') {
      if ((w.toolGroups ?? []).length === 0) problems.push(`${at} must list the tool groups that may run under the connection’s own account.`)
      for (const g of w.writesAcceptedFor ?? []) if (!(w.toolGroups ?? []).includes(g)) problems.push(`${at} accepts writes for “${g}”, which it does not list.`)
    } else if ((w.writesAcceptedFor ?? []).length > 0) problems.push(`${at} accepts shared-account writes, which only the connection’s own account uses.`)
  })
  return problems
}

const fill = (template: string, m: IdentityMapping): string =>
  template.replace(/\{remoteUserId\}/g, m.remoteUserId).replace(/\{remoteLogin\}/g, m.remoteLogin ?? m.remoteUserId)

function fillJson(v: Json, m: IdentityMapping): Json {
  if (v === '{remoteUserId}') return m.remoteUserId
  if (v === '{remoteLogin}') return m.remoteLogin ?? m.remoteUserId
  if (Array.isArray(v)) return v.map((x) => fillJson(x as Json, m))
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillJson(x, m)]))
  return v
}

/** Read or write for a resolve: the spec's declared effect, else the given operation; `write` when unsure. */
function callKind(input: Pick<ResolveCallIdentityInput, 'spec' | 'operation'>): 'read' | 'write' {
  const fromSpec = input.spec === undefined ? undefined : operationKind(input.spec)
  if (fromSpec === 'write' || input.operation === 'write') return 'write'
  return fromSpec === 'read' || input.operation === 'read' ? 'read' : 'write'
}

const SAFE_HEADER_VALUE = /^[\x20-\x7E]*$/

/**
 * Pick the way this call runs under, for this person.
 * @returns the way, its credential and `ranAs`; or a typed refusal (`needs_connect` first, then `no_mapping`,
 *   `not_allowed_under_shared`, `no_way`).
 */
export async function resolveCallIdentity(input: ResolveCallIdentityInput): Promise<CallIdentity | CallIdentityRefusal> {
  const { person, connectionId, toolGroup, ports } = input
  const now = input.now ?? (() => new Date())
  const tried: WayTried[] = []
  const operation = callKind(input)
  let worst: { kind: CallIdentityRefusalKind; reason: string } | undefined
  const note = (way: CallWay, kind: CallIdentityRefusalKind, reason: string): void => {
    tried.push({ way, reason })
    if (worst === undefined || RANK[kind] < RANK[worst.kind]) worst = { kind, reason }
  }
  // Once a way that acts as the person could not, the shared account is never used for this call.
  let personWayFailed = false
  const problems = checkConnectionWays(input.ways)
  if (problems.length > 0) return { ok: false, refusal: 'no_way', reason: 'bad_configuration', sentence: SENTENCES['no_way']!, connectionId, tried: [] }

  const open = async (ref: string | undefined): Promise<CredentialMaterial | undefined> => {
    if (ref === undefined) return undefined
    try { return await ports.credentials(ref) } catch { return undefined }
  }
  const onCall = (subject?: string): PersonOnCall => ({ tenantId: person.tenantId, personId: person.personId, connectionId, ...(subject === undefined ? {} : { subject }), ports })
  const accountKey = (ref: string): string => JSON.stringify(['account', person.tenantId, connectionId, ref])
  const ctx = { send: input.send, cache: input.cache, now }

  for (const w of input.ways) {
    if (w.way !== 'shared_filtered' && w.toolGroups !== undefined && !w.toolGroups.includes(toolGroup)) { tried.push({ way: w.way, reason: 'not_for_group' }); continue }
    const via = w.accountLabel ?? w.credentialRef
    switch (w.way) {
      case 'person_sign_in': {
        const material = await open(w.credentialRef)
        if (material === undefined) { personWayFailed = true; note(w.way, 'no_way', 'no_credential'); continue }
        if (material.kind !== 'oauth_person' && material.kind !== 'oauth_token_exchange') { personWayFailed = true; note(w.way, 'no_way', 'wrong_kind'); continue }
        const probe = await obtainPersonToken(material.kind, material, onCall(), ctx)
        if (!probe.ok) {
          personWayFailed = true
          if (probe.code === 'NEEDS_CONNECT') note(w.way, 'needs_connect', 'connect')
          else if (probe.code === 'NEEDS_SIGN_IN') note(w.way, 'needs_connect', 'sign_in_again')
          else note(w.way, 'no_way', 'sign_in_failed')
          continue
        }
        const p = onCall()
        return {
          ok: true, way: w.way, tried, operation,
          ranAs: { way: w.way, tenantId: person.tenantId, personId: person.personId },
          credential: (request) => applyCredential(request, material, { ...ctx, cacheKey: '', person: p }),
        }
      }
      case 'impersonation': {
        let mapping: IdentityMapping | undefined
        try { mapping = ports.mappings === undefined ? undefined : await ports.mappings.find({ tenantId: person.tenantId, personId: person.personId, connectionId }) } catch { mapping = undefined }
        if (mapping === undefined || mapping.remoteUserId === '') { personWayFailed = true; note(w.way, 'no_mapping', 'no_mapping'); continue }
        if (!mapping.verified) { personWayFailed = true; note(w.way, 'no_mapping', 'unverified'); continue }
        if (mapping.privileged === true) { personWayFailed = true; note(w.way, 'no_mapping', 'privileged'); continue }
        const material = await open(w.credentialRef)
        if (material === undefined) { personWayFailed = true; note(w.way, 'no_way', 'no_credential'); continue }
        const recipe = w.recipe!
        const ranAs: RanAs = { way: w.way, tenantId: person.tenantId, personId: person.personId, remoteUser: mapping.remoteUserId, ...(via === undefined ? {} : { viaAccount: via }) }
        const remoteUser = { id: mapping.remoteUserId, ...(mapping.remoteLogin === undefined ? {} : { login: mapping.remoteLogin }) }
        if (recipe.style === 'assertion_subject') {
          if (material.kind !== 'oauth_jwt_bearer' && material.kind !== 'oauth_saml_bearer') { personWayFailed = true; note(w.way, 'no_way', 'wrong_kind'); continue }
          const subject = recipe.subject === 'remote_login' ? (mapping.remoteLogin ?? '') : mapping.remoteUserId
          if (subject === '') { personWayFailed = true; note(w.way, 'no_mapping', 'no_mapping'); continue }
          const p = onCall(subject)
          const probe = await obtainPersonToken(material.kind, material, p, ctx)
          if (!probe.ok) { personWayFailed = true; note(w.way, 'no_way', 'sign_in_failed'); continue }
          return { ok: true, way: w.way, tried, operation, ranAs, remoteUser, credential: (request) => applyCredential(request, material, { ...ctx, cacheKey: '', person: p }) }
        }
        if (isPersonKind(material.kind)) { personWayFailed = true; note(w.way, 'no_way', 'wrong_kind'); continue }
        const base = (request: WireRequest): Promise<ApplyResult> => applyCredential(request, material, { ...ctx, cacheKey: accountKey(w.credentialRef!) })
        if (recipe.style === 'header') {
          const value = fill(recipe.value, mapping)
          if (!SAFE_HEADER_VALUE.test(value)) { personWayFailed = true; note(w.way, 'no_mapping', 'unusable_mapping'); continue }
          const header = recipe.header.toLowerCase()
          return {
            ok: true, way: w.way, tried, operation, ranAs, remoteUser,
            credential: async (request) => {
              const r = await base(request)
              return r.ok ? { ok: true, request: { ...r.request, headers: { ...r.request.headers, [header]: value } } } : r
            },
          }
        }
        // pre_call: a session as the user, cached per tenant, connection and person.
        const sessionKey = JSON.stringify(['session', person.tenantId, connectionId, person.personId, w.credentialRef, mapping.remoteUserId])
        const session = async (): Promise<string | undefined> => input.cache.get(sessionKey, async () => {
          const body = recipe.body === undefined ? undefined : JSON.stringify(fillJson(recipe.body, mapping))
          const pre = await base({ method: recipe.method, url: recipe.url, headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body }) })
          if (!pre.ok) throw new Error(pre.code)
          const r = await input.send(pre.request)
          if (!r.ok || r.status < 200 || r.status >= 300) throw new Error('PRE_CALL_FAILED')
          let parsed: unknown
          try { parsed = JSON.parse(r.body) } catch { throw new Error('PRE_CALL_FAILED') }
          const t = getAt(parsed, recipe.tokenPath)
          if (typeof t !== 'string' || t === '' || !SAFE_HEADER_VALUE.test(t)) throw new Error('PRE_CALL_FAILED')
          return { token: t, expiresInSeconds: recipe.lifetimeSeconds ?? 300 }
        }, () => now().getTime()).catch(() => undefined)
        if ((await session()) === undefined) { personWayFailed = true; note(w.way, 'no_way', 'sign_in_failed'); continue }
        const header = recipe.header.toLowerCase()
        return {
          ok: true, way: w.way, tried, operation, ranAs, remoteUser,
          credential: async (request) => {
            const t = await session()
            if (t === undefined) return refusal('KEY_REJECTED', 'A session as you could not be opened, so nothing was sent.')
            return { ok: true, request: { ...request, headers: { ...request.headers, [header]: `${recipe.prefix ?? ''}${t}` } } }
          },
        }
      }
      case 'shared_filtered': {
        if (personWayFailed) { tried.push({ way: w.way, reason: 'no_fallback_from_person' }); continue }
        if (!(w.toolGroups ?? []).includes(toolGroup)) { note(w.way, 'not_allowed_under_shared', 'group_not_listed'); continue }
        if (operation === 'write' && !(w.writesAcceptedFor ?? []).includes(toolGroup)) { note(w.way, 'not_allowed_under_shared', 'write_not_accepted'); continue }
        if (input.accessDefinition === undefined) { note(w.way, 'not_allowed_under_shared', 'no_access_definition'); continue }
        const material = await open(w.credentialRef)
        if (material === undefined) { note(w.way, 'no_way', 'no_credential'); continue }
        if (isPersonKind(material.kind)) { note(w.way, 'no_way', 'wrong_kind'); continue }
        return {
          ok: true, way: w.way, tried, operation,
          ranAs: { way: w.way, tenantId: person.tenantId, personId: person.personId, ...(via === undefined ? {} : { viaAccount: via }) },
          credential: (request) => applyCredential(request, material, { ...ctx, cacheKey: accountKey(w.credentialRef!) }),
        }
      }
      case 'browser_as_person':
        return { ok: true, way: w.way, tried, operation, ranAs: { way: w.way, tenantId: person.tenantId, personId: person.personId } }
    }
  }
  const final = worst ?? { kind: 'no_way' as const, reason: 'no_way' }
  return { ok: false, refusal: final.kind, reason: final.reason, sentence: SENTENCES[final.reason] ?? SENTENCES['no_way']!, connectionId, tried }
}

/**
 * Run one operation under a resolved identity. Under the shared account the tool's access definition is applied to
 * the person (filter joined into the read, code-set submit values, result check) and is required; a write there also
 * needs code-set submit values. `ranAs` goes onto the result.
 * @param run The run without its credential, person or access.
 * @param identity What {@link resolveCallIdentity} chose.
 * @param options The person (from the host; must be the one the identity was resolved for), the access definition,
 *   extra filter languages.
 */
export async function runOperationAs(
  run: Omit<RunInput, 'credential' | 'person' | 'access' | 'ranAs'>,
  identity: CallIdentity,
  options: { readonly person: PersonScope; readonly accessDefinition?: AccessDefinition | undefined; readonly languages?: Readonly<Record<string, FilterLanguage>> | undefined },
): Promise<RunResult> {
  const refused = (r: ConnectRefusal): RunResult => ({ outcome: 'refused', code: r.code, status: 0, output: {}, sentence: r.sentence, detail: '', pages: 0, truncated: false, sent: false, safeToRepeat: true, callRefs: [], ranAs: identity.ranAs })
  if (options.person.personId !== identity.ranAs.personId || options.person.tenantId !== identity.ranAs.tenantId) return refused(refusal('WRONG_PERSON', 'This call was set up for someone else, so nothing was sent.'))
  if (identity.credential === undefined) return refused(refusal('NOT_AN_API_WAY', 'This runs in the browser as you, not as a call.'))
  const isWrite = operationKind(run.spec) === 'write'
  if (isWrite && identity.operation !== 'write') return refused(refusal('RESOLVED_FOR_READ', 'This makes a change, but the way to reach the application was chosen for reading, so nothing was sent.'))
  let access: RunInput['access']
  if (identity.way === 'shared_filtered') {
    const def = options.accessDefinition
    if (def === undefined) return refused(refusal('NO_ACCESS_DEFINITION', 'This can’t run under the connection’s own account without an access definition, so nothing was sent.'))
    if (isWrite && (def.submit ?? []).length === 0) return refused(refusal('NO_ACCESS_DEFINITION', 'This change can’t be made under the connection’s own account without saying who it is for, so nothing was sent.'))
    if (!isWrite && def.read === undefined && def.results === undefined) return refused(refusal('NO_ACCESS_DEFINITION', 'This can’t be read under the connection’s own account without a filter for you, so nothing was sent.'))
    const applied = applyAccessDefinition(def, options.person, { languages: options.languages })
    if (!applied.ok) return refused(applied)
    access = applied.access
  }
  return runOperation({ ...run, credential: identity.credential, person: options.person, ranAs: identity.ranAs, ...(access === undefined ? {} : { access }) })
}
