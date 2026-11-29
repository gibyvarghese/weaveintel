/**
 * @weaveintel/tools — Provenance guard for record references
 *
 * A model can be talked into acting on a record it never looked at: an id it guessed, or one written inside
 * untrusted text. The guard refuses that. Before a side-effecting tool runs, every argument the tool's schema marks
 * as a record reference (`x-reference` on the JSON-schema property) must equal a value this run has SEEN — from a
 * read tool's result, a value the host resolved, or one the person typed. A refused call never reaches the tool;
 * the model gets a recoverable message telling it how to find the real value.
 *
 * What counts as side-effecting comes from the tool's `riskLevel` (core's `ToolSchema`), which YOU set from your own
 * catalogue — never from a hint a remote server sent. `'read-only'` reads; `'external-side-effect'` sends;
 * `'write' | 'destructive' | 'privileged' | 'financial'` write. A tool with no `riskLevel` is treated as a write
 * (fail closed).
 */

import type { ExecutionContext, JsonSchema, Tool, ToolInput, ToolOutput, ToolRegistry, ToolRiskLevel, ToolSchema } from '@weaveintel/core';

/** The JSON-schema annotation that marks a property as holding a record reference. Its value names the table. */
export const REFERENCE_KEYWORD = 'x-reference';

/** What a tool does, as the provenance guard sees it. */
export type ToolEffect = 'reads' | 'writes' | 'sends';

/** The effect implied by a risk level. Undefined risk is a write (fail closed). */
export function toolEffectOf(riskLevel: ToolRiskLevel | undefined): ToolEffect {
  switch (riskLevel) {
    case 'read-only':
      return 'reads';
    case 'external-side-effect':
      return 'sends';
    default:
      return 'writes';
  }
}

/** The risk level that expresses an effect (for building a schema from your catalogue's own effect column). */
export function riskLevelForEffect(effect: ToolEffect): ToolRiskLevel {
  return effect === 'reads' ? 'read-only' : effect === 'sends' ? 'external-side-effect' : 'write';
}

/**
 * Mark a property schema as a record reference to `table` (`'*'` for any table). For an array property, the
 * annotation goes on the property and every item is checked.
 *
 * ```ts
 * parameters: { type: 'object', properties: { case_id: referenceProperty({ type: 'string' }, 'case') } }
 * ```
 */
export function referenceProperty<S extends JsonSchema>(schema: S, table = '*'): S & { readonly [REFERENCE_KEYWORD]: string } {
  return { ...schema, [REFERENCE_KEYWORD]: table };
}

/** One top-level input that holds a record reference. */
export interface ReferenceField {
  readonly field: string;
  readonly table: string;
  /** True when the property is an array of references. */
  readonly many: boolean;
}

/** The top-level parameters marked `x-reference` (on the property, or on an array property's `items`). */
export function referenceFieldsOf(parameters: JsonSchema | undefined): ReferenceField[] {
  const props = parameters?.properties ?? {};
  const out: ReferenceField[] = [];
  for (const [field, prop] of Object.entries(props)) {
    const own = prop?.[REFERENCE_KEYWORD];
    const item = prop?.items?.[REFERENCE_KEYWORD];
    const table = typeof own === 'string' && own !== '' ? own : typeof item === 'string' && item !== '' ? item : undefined;
    if (table === undefined) continue;
    out.push({ field, table, many: prop.type === 'array' || (own === undefined && item !== undefined) });
  }
  return out;
}

/** A value the run has seen, and where it came from. */
export interface SeenValue {
  readonly value: string;
  /** Where it came from, e.g. `'read'`, `'resolved'`, `'person'`. */
  readonly source: string;
  /** The tool (or step) that showed it. */
  readonly via?: string;
  readonly table?: string;
  readonly label?: string;
}

/** What the run has seen: plain strings or {@link SeenValue}s. */
export type SeenSet = Iterable<string | SeenValue>;

/** Why a call was refused. */
export interface ProvenanceProblem {
  /** The reference inputs whose value (or one of whose items) was never seen. */
  readonly fields: readonly string[];
  /** The recoverable message for the model. */
  readonly message: string;
}

export interface ProvenanceCheckOptions {
  /** How to decide the effect. Default: `toolEffectOf(schema.riskLevel)`. Pass your own catalogue's answer here. */
  effectOf?: (schema: ToolSchema) => ToolEffect;
  /** Your own wording of the refusal (e.g. name your resolver tool). */
  message?: (fields: readonly string[], schema: ToolSchema) => string;
}

const scalar = (v: unknown): string | undefined =>
  typeof v === 'string' ? v : typeof v === 'number' || typeof v === 'bigint' ? String(v) : undefined;

function defaultMessage(fields: readonly string[]): string {
  return (
    `Not run: ${fields.join(', ')} must be a value found in this run (from a read, or given by the person), not one written by hand. ` +
    'Look the record up with a read tool, then call this again with the exact value it gives.'
  );
}

function knownValues(seen: SeenSet): Set<string> {
  const known = new Set<string>();
  for (const s of seen) known.add(typeof s === 'string' ? s : s.value);
  return known;
}

/**
 * The pure check. Undefined: the call may go ahead. A read is never checked; an absent, null or empty reference
 * input is not checked (the tool's own schema decides whether it is required). Every item of an array is checked;
 * a value that is not a string or number counts as unseen.
 */
export function provenanceProblem(
  schema: ToolSchema,
  args: Readonly<Record<string, unknown>>,
  seen: SeenSet,
  opts: ProvenanceCheckOptions = {},
): ProvenanceProblem | undefined {
  const effect = (opts.effectOf ?? ((s: ToolSchema) => toolEffectOf(s.riskLevel)))(schema);
  if (effect === 'reads') return undefined;
  const refs = referenceFieldsOf(schema.parameters);
  if (refs.length === 0) return undefined;
  const known = knownValues(seen);
  const unseen: string[] = [];
  for (const { field } of refs) {
    const v = args[field];
    if (v === undefined || v === null || v === '') continue;
    const items = Array.isArray(v) ? v : [v];
    for (const item of items) {
      const s = scalar(item);
      if (s === undefined || !known.has(s)) {
        unseen.push(field);
        break;
      }
    }
  }
  if (unseen.length === 0) return undefined;
  return { fields: unseen, message: (opts.message ?? defaultMessage)(unseen, schema) };
}

// ─── Seen values from a read ─────────────────────────────────

const LABEL_KEYS = ['label', 'display_value', 'name', 'title', 'number', 'short_description', 'summary'];

export interface SeenValuesOptions {
  /** The tool that answered (recorded as `via`). */
  via?: string;
  /** The `source` recorded (default `'read'`). */
  source?: string;
  /** The most values taken from one answer (default 200). */
  max?: number;
}

/**
 * The values a read's answer showed: every short id-like scalar (no whitespace, at most 128 characters) in its
 * JSON, with the label beside it when its object has one, and the table when an enclosing object names one
 * (`table`). A `{ value, display_value }` pair is a reference with its label. Text that is not JSON shows nothing:
 * its words are not values.
 */
export function seenValuesOf(content: string, opts: SeenValuesOptions = {}): SeenValue[] {
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    return [];
  }
  const max = opts.max ?? 200;
  const source = opts.source ?? 'read';
  const out: SeenValue[] = [];
  const have = new Set<string>();
  const push = (value: string, label: string | undefined, table: string | undefined): void => {
    if (out.length >= max || have.has(value) || value === '' || value.length > 128 || /\s/.test(value)) return;
    have.add(value);
    out.push({
      value,
      source,
      ...(opts.via !== undefined ? { via: opts.via } : {}),
      ...(table !== undefined ? { table } : {}),
      ...(label !== undefined && label !== value ? { label } : {}),
    });
  };
  const walk = (node: unknown, depth: number, outerTable: string | undefined): void => {
    if (depth > 8 || out.length >= max) return;
    if (Array.isArray(node)) {
      for (const n of node) walk(n, depth + 1, outerTable);
      return;
    }
    if (node === null || typeof node !== 'object') {
      const s = scalar(node);
      if (s !== undefined) push(s, undefined, outerTable);
      return;
    }
    const obj = node as Record<string, unknown>;
    const ownTable = obj['table'];
    const table = typeof ownTable === 'string' && ownTable !== '' ? ownTable : outerTable;
    const labelKey = LABEL_KEYS.find((k) => typeof obj[k] === 'string' && obj[k] !== '');
    const label = labelKey === undefined ? undefined : String(obj[labelKey]);
    for (const [k, v] of Object.entries(obj)) {
      if (v !== null && typeof v === 'object') {
        if (!Array.isArray(v)) {
          const pair = v as Record<string, unknown>;
          const pv = scalar(pair['value']);
          const dv = pair['display_value'];
          if (pv !== undefined && typeof dv === 'string') push(pv, dv, table);
        }
        walk(v, depth + 1, table);
        continue;
      }
      const s = scalar(v);
      if (s !== undefined && k !== 'table') push(s, k === labelKey ? undefined : label, table);
    }
  };
  walk(data, 0, undefined);
  return out;
}

// ─── The guard ───────────────────────────────────────────────

export interface ProvenanceGuardOptions extends ProvenanceCheckOptions {
  /** The values this run has seen so far: what reads showed, what you resolved, what the person typed. */
  seen: () => SeenSet;
  /**
   * Called with the values a successful read showed. Feed them into whatever `seen()` reads. A refused or failed
   * read (`isError`) shows nothing.
   */
  onSeen?: (values: SeenValue[], tool: ToolSchema, ctx: ExecutionContext) => void;
  /** How to take values from a read's output. Default: {@link seenValuesOf} over `output.content`. */
  extractSeen?: (output: ToolOutput, tool: ToolSchema) => SeenValue[];
  /** Called when a call is refused (for audit). */
  onRefused?: (problem: ProvenanceProblem, tool: ToolSchema, input: ToolInput, ctx: ExecutionContext) => void;
}

/** The `metadata.code` of a refused call. */
export const VALUE_NOT_SEEN = 'VALUE_NOT_SEEN';

/** Wrap one tool with the provenance guard. */
export function createProvenanceGuardedTool(tool: Tool, opts: ProvenanceGuardOptions): Tool {
  const effectOf = opts.effectOf ?? ((s: ToolSchema) => toolEffectOf(s.riskLevel));
  const extract = opts.extractSeen ?? ((o: ToolOutput, s: ToolSchema) => seenValuesOf(o.content, { via: s.name }));
  return {
    schema: tool.schema,
    async invoke(ctx: ExecutionContext, input: ToolInput): Promise<ToolOutput> {
      const args = input.arguments ?? {};
      const problem = provenanceProblem(tool.schema, args, opts.seen(), opts);
      if (problem) {
        opts.onRefused?.(problem, tool.schema, input, ctx);
        return { content: problem.message, isError: true, metadata: { refused: true, code: VALUE_NOT_SEEN, fields: problem.fields } };
      }
      const output = await tool.invoke(ctx, input);
      if (opts.onSeen && !output.isError && effectOf(tool.schema) === 'reads') {
        const values = extract(output, tool.schema);
        if (values.length > 0) opts.onSeen(values, tool.schema, ctx);
      }
      return output;
    },
  };
}

/**
 * Wrap a registry: every tool it hands out is guarded. The wrapper reads `inner` live, so a tool that appears in
 * `inner` later (e.g. one a deferred registry's `find_tools` loaded) is guarded too.
 */
export function createProvenanceGuardedRegistry(inner: ToolRegistry, opts: ProvenanceGuardOptions): ToolRegistry {
  const wrapped = new WeakMap<Tool, Tool>();
  const guard = (t: Tool): Tool => {
    let w = wrapped.get(t);
    if (!w) {
      w = createProvenanceGuardedTool(t, opts);
      wrapped.set(t, w);
    }
    return w;
  };
  return {
    register: (tool) => inner.register(tool),
    unregister: (name) => inner.unregister(name),
    get(name) {
      const t = inner.get(name);
      return t ? guard(t) : undefined;
    },
    list: () => inner.list().map(guard),
    listByTag: (tag) => inner.listByTag(tag).map(guard),
    toDefinitions: () => inner.toDefinitions(),
  };
}
