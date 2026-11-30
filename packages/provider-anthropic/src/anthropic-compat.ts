// ============================================================================
// Anthropic request compatibility — what a model will not accept, learned from its own answers
// ============================================================================
//
// Two kinds of request settings break on some Claude models:
//   1. Structured output (`output_config.format.schema`) accepts only part of JSON Schema. Numeric bounds
//      (minimum, maximum, multipleOf…), string lengths (minLength, maxLength), array bounds past 1 item
//      (maxItems, minItems > 1, uniqueItems) and an `additionalProperties` other than false are refused with a 400.
//      `sanitizeOutputSchema` removes them before sending; the caller still validates the answer against the
//      full schema, so nothing the schema promised is lost.
//   2. Sampling settings (temperature, top_p, top_k) and a forced tool choice (`any` / `tool`) are refused by
//      newer models. Which models refuse is not kept as a list of names here: the first 400 that names the
//      setting teaches it, the call is sent once more without it, and the model id is remembered for the life
//      of the process so later calls skip it straight away.
//
// Pure apart from the in-process memory of what each model refused.

/** Keywords structured output refuses outright. */
const REFUSED_KEYWORDS = new Set([
  'minimum', 'maximum', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf',
  'minLength', 'maxLength', 'maxItems', 'uniqueItems', 'minProperties', 'maxProperties',
])

/** Keys whose values are a single sub-schema. */
const ONE_SCHEMA = ['items', 'not', 'if', 'then', 'else', 'contains', 'additionalItems']
/** Keys whose values are a list of sub-schemas. */
const MANY_SCHEMAS = ['anyOf', 'allOf', 'oneOf', 'prefixItems']
/** Keys whose values map names to sub-schemas. */
const NAMED_SCHEMAS = ['properties', '$defs', 'definitions', 'patternProperties']

/**
 * A copy of a JSON schema with what Anthropic's structured output refuses taken out. Objects get
 * `additionalProperties: false`; `minItems` above 1 is dropped (0 and 1 are accepted).
 * @param schema Any JSON schema value.
 * @public
 */
export function sanitizeOutputSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeOutputSchema)
  if (schema === null || typeof schema !== 'object') return schema
  const src = schema as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(src)) {
    if (REFUSED_KEYWORDS.has(k)) continue
    if (k === 'minItems' && typeof v === 'number' && v > 1) continue
    if (k === 'additionalProperties') continue
    if (ONE_SCHEMA.includes(k)) out[k] = sanitizeOutputSchema(v)
    else if (MANY_SCHEMAS.includes(k) && Array.isArray(v)) out[k] = v.map(sanitizeOutputSchema)
    else if (NAMED_SCHEMAS.includes(k) && v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([n, s]) => [n, sanitizeOutputSchema(s)]))
    } else out[k] = v
  }
  const isObject = src['type'] === 'object' || (Array.isArray(src['type']) && (src['type'] as unknown[]).includes('object')) || 'properties' in src
  if (isObject) out['additionalProperties'] = false
  return out
}

/** A setting a model has refused. @public */
export type RefusedSetting = 'sampling' | 'forced_tool'

const refusedByModel = new Map<string, Set<RefusedSetting>>()

/** What this model is known to refuse (learned in this process). @public */
export function refusedSettings(modelId: string): ReadonlySet<RefusedSetting> {
  return refusedByModel.get(modelId) ?? new Set()
}

/** Forget what every model refused (tests). @public */
export function resetRefusedSettings(): void {
  refusedByModel.clear()
}

function remember(modelId: string, s: RefusedSetting): void {
  const set = refusedByModel.get(modelId) ?? new Set<RefusedSetting>()
  set.add(s)
  refusedByModel.set(modelId, set)
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : typeof err === 'string' ? err : ''
}

/**
 * Which setting a 400 says the model refused, if any.
 * @param err The error the request threw.
 * @public
 */
export function refusalIn(err: unknown): RefusedSetting | undefined {
  const m = messageOf(err)
  if (!/\(400\)/.test(m) && !/invalid_request/i.test(m)) return undefined
  if (/\b(temperature|top_p|top_k)\b/i.test(m)) return 'sampling'
  if (/tool_choice/i.test(m)) return 'forced_tool'
  return undefined
}

/**
 * Take out of the body what the model is known to refuse: sampling settings, and a forced tool choice (which
 * becomes `auto`). Returns true when anything changed.
 * @param body The request body (changed in place).
 * @param refused What the model refuses.
 * @public
 */
export function stripRefused(body: Record<string, unknown>, refused: ReadonlySet<RefusedSetting>): boolean {
  let changed = false
  if (refused.has('sampling')) {
    for (const k of ['temperature', 'top_p', 'top_k']) if (k in body) { delete body[k]; changed = true }
  }
  if (refused.has('forced_tool')) {
    const tc = body['tool_choice'] as { type?: unknown } | undefined
    if (tc !== undefined && (tc.type === 'any' || tc.type === 'tool')) {
      body['tool_choice'] = { type: 'auto', ...('disable_parallel_tool_use' in (tc as object) ? { disable_parallel_tool_use: (tc as Record<string, unknown>)['disable_parallel_tool_use'] } : {}) }
      changed = true
    }
  }
  return changed
}

/**
 * Learn from a refusal: remember it for the model and strip it from the body. True when a retry is worth sending
 * (the refused setting was in the body).
 * @public
 */
export function learnRefusal(modelId: string, body: Record<string, unknown>, err: unknown): boolean {
  const refused = refusalIn(err)
  if (refused === undefined) return false
  remember(modelId, refused)
  return stripRefused(body, new Set([refused]))
}
