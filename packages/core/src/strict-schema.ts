// ============================================================================
// Strict structured output — a schema a strict server accepts, and the answer read back as the caller's schema meant it
// ============================================================================
//
// OpenAI's strict mode (`strict: true` on a json_schema answer or a function tool), and every server that copies it
// (Azure OpenAI and the other OpenAI-compatible APIs), requires every object to list EVERY property in `required`
// and to say `additionalProperties: false`. A caller's ordinary schema leaves optional fields out of `required`, and
// the request is refused with a 400. So, for a strict answer:
//   - `toStrictSchema` lists every property as required and makes each one that was optional nullable
//     (`anyOf: [<its schema>, { type: 'null' }]`), at every depth, and closes every object;
//   - `dropAddedNulls` reads the answer back: a `null` the model gave for a field that was optional in the caller's
//     schema is removed, so the caller sees "absent", exactly as its own schema allows.
// A null for a field the caller's schema itself allowed to be null is kept. Pure.

type Schema = Record<string, unknown>

const isObj = (v: unknown): v is Schema => v !== null && typeof v === 'object' && !Array.isArray(v)

const isObjectSchema = (s: Schema): boolean =>
  s['type'] === 'object' || (Array.isArray(s['type']) && (s['type'] as unknown[]).includes('object')) || isObj(s['properties'])

const nullable = (s: unknown): Schema => (isObj(s) && Array.isArray(s['anyOf']) ? { ...s, anyOf: [...(s['anyOf'] as unknown[]), { type: 'null' }] } : { anyOf: [s, { type: 'null' }] })

/**
 * A copy of the schema OpenAI's strict mode accepts: every property required, the optional ones nullable, every
 * object closed.
 * @public
 */
export function toStrictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toStrictSchema)
  if (!isObj(schema)) return schema
  const out: Schema = {}
  for (const [k, v] of Object.entries(schema)) {
    if (k === 'properties' && isObj(v)) continue
    if ((k === 'items' || k === 'not' || k === 'additionalItems') && isObj(v)) out[k] = toStrictSchema(v)
    else if ((k === 'anyOf' || k === 'allOf' || k === 'oneOf' || k === 'prefixItems') && Array.isArray(v)) out[k] = v.map(toStrictSchema)
    else if ((k === '$defs' || k === 'definitions') && isObj(v)) out[k] = Object.fromEntries(Object.entries(v).map(([n, s]) => [n, toStrictSchema(s)]))
    else out[k] = v
  }
  if (isObjectSchema(schema)) {
    const props = isObj(schema['properties']) ? (schema['properties'] as Schema) : {}
    const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as unknown[]).map(String) : [])
    out['properties'] = Object.fromEntries(Object.entries(props).map(([n, s]) => [n, required.has(n) ? toStrictSchema(s) : nullable(toStrictSchema(s))]))
    out['required'] = Object.keys(props)
    out['additionalProperties'] = false
  }
  return out
}

/** True when the schema itself already accepts null. */
function allowsNull(s: unknown): boolean {
  if (!isObj(s)) return false
  if (s['type'] === 'null' || (Array.isArray(s['type']) && (s['type'] as unknown[]).includes('null'))) return true
  return ['anyOf', 'oneOf'].some((k) => Array.isArray(s[k]) && (s[k] as unknown[]).some(allowsNull))
}

/**
 * The answer as the caller's own schema meant it: a null given for a field that schema left optional (and did not
 * allow to be null) is removed, at every depth.
 * @param value The parsed answer.
 * @param schema The caller's ORIGINAL schema (before `toStrictSchema`).
 * @public
 */
export function dropAddedNulls(value: unknown, schema: unknown): unknown {
  if (!isObj(schema)) return value
  if (Array.isArray(value)) return isObj(schema['items']) ? value.map((v) => dropAddedNulls(v, schema['items'])) : value
  if (!isObj(value)) return value
  const props = isObj(schema['properties']) ? (schema['properties'] as Schema) : {}
  const required = new Set(Array.isArray(schema['required']) ? (schema['required'] as unknown[]).map(String) : [])
  const out: Schema = {}
  for (const [k, v] of Object.entries(value)) {
    const s = props[k]
    if (v === null && s !== undefined && !required.has(k) && !allowsNull(s)) continue
    out[k] = s === undefined ? v : dropAddedNulls(v, s)
  }
  return out
}

/** The answer text read back through `dropAddedNulls`; the text unchanged when it is not JSON. @public */
export function readStrictAnswer(content: string, schema: unknown): string {
  if (content.trim() === '') return content
  try {
    return JSON.stringify(dropAddedNulls(JSON.parse(content), schema))
  } catch {
    return content
  }
}
