// SPDX-License-Identifier: MIT
// ============================================================================
// The model-facing `resolve_value` tool
// ============================================================================
//
// One tool a model calls before it uses any id, moment or choice: it dispatches by kind to the resolvers, reports
// each exact value through `onSeen` (so a later write can check its provenance), and answers plain text telling the
// model to echo an exact value back to the person, or to ask the person to pick, or to ask rather than guess. The
// structured `Resolution` rides along in `metadata.resolution` for a host to render however it likes.
//
// Any model: pass the calling model's capability `profile`. A model that calls tools through a prompt, or cannot
// be held to a JSON schema, often sends loose arguments ("Date_Time", `normalized`, `text` for words, the
// arguments as a JSON string). With such a profile the tool reads those forms (`readResolveArgs`); it still never
// guesses a kind it cannot read, and its answers keep saying "ask the person" rather than "pick one".

import { agenticOf, jsonFromText, weaveTool, type ExecutionContext, type ModelCapabilityProfile, type Tool } from '@weaveintel/core';
import { resolveChoice, type ChoiceOption } from './choice.js';
import { resolveDateTime, type ResolveLabelOptions } from './datetime.js';
import { resolveRecord, type RecordPorts } from './record.js';
import type { Resolution, ResolveOptions } from './types.js';

/** The kinds the tool resolves. `person` and `group` are records of the host's configured tables. @public */
export type ResolveValueKind = 'date_time' | 'date' | 'record' | 'person' | 'group' | 'choice';

/** @public */
export const RESOLVE_VALUE_KINDS: readonly ResolveValueKind[] = [
  'date_time',
  'date',
  'record',
  'person',
  'group',
  'choice',
];

/** The tool's default name as a model sees it. @public */
export const RESOLVE_VALUE_TOOL = 'resolve_value';

/** What the model is told. @public */
export const RESOLVE_VALUE_DESCRIPTION =
  "Turn the person's words into an exact value before you use it — never write an id, a moment or a choice yourself. " +
  'kind: date_time | date | record | person | group | choice. words: what the person said ("tomorrow at 10", "my laptop", "the network team", "high"). ' +
  "For date_time/date also give normalised: your reading of the words as a wall clock in the person's time (YYYY-MM-DDTHH:MM, or YYYY-MM-DD for a date), worked out from the now and zone you were given. " +
  'For record give table; for choice give table and field. ' +
  'Answers: "Use <value>" (exact — use exactly that value and tell the person what you understood), "Ask the person to pick" (candidates — show them the options and let them choose; never choose for them), or "Nothing exact" (ask the person; do not guess).';

/** Its parameters, as JSON Schema. @public */
export const RESOLVE_VALUE_PARAMETERS = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: [...RESOLVE_VALUE_KINDS] },
    words: { type: 'string', description: "The person's own words." },
    table: { type: 'string', description: 'For record and choice: the table.' },
    field: { type: 'string', description: 'For choice: the field whose list to match.' },
    normalised: {
      type: 'string',
      description:
        "For date_time/date: your wall-clock reading, YYYY-MM-DDTHH:MM or YYYY-MM-DD, in the person's time.",
    },
  },
  required: ['kind', 'words'],
} as const;

/** An exact value the tool produced, reported to the host. @public */
export interface ResolvedValue {
  readonly value: string;
  /** Always `resolved`: the value came from a resolver, not from the model. */
  readonly source: 'resolved';
  /** `<tool name>:<kind>`. */
  readonly via: string;
  readonly kind: ResolveValueKind;
  /** The table, when it is a record id or a choice of a table's field. */
  readonly table?: string | undefined;
  readonly label?: string | undefined;
}

/** What the tool needs from the host. Every read is as the person in `ctx`. @public */
export interface ResolveValueDeps {
  /** The server's clock (ms). */
  readonly now: () => number;
  /** The person's IANA zone. */
  readonly zoneOf: (ctx: ExecutionContext) => string | Promise<string>;
  /** The record ports bound to the person in `ctx`; undefined when nobody is signed in. */
  readonly recordPortsFor: (
    ctx: ExecutionContext,
  ) => RecordPorts | undefined | Promise<RecordPorts | undefined>;
  /** The person's id as `belongsTo` understands it (for "my …"). */
  readonly personOf?: ((ctx: ExecutionContext) => string | undefined) | undefined;
  /** A field's choice list, as the person may see it; undefined when there is no such field. */
  readonly choicesOf?:
    | ((
        ctx: ExecutionContext,
        table: string,
        field: string,
      ) => Promise<readonly ChoiceOption[] | undefined> | readonly ChoiceOption[] | undefined)
    | undefined;
  /** The tables `person` and `group` resolve against. */
  readonly personTable?: string | undefined;
  readonly groupTable?: string | undefined;
  /** Told of every exact value, so a later write may check it was resolved. */
  readonly onSeen?:
    | ((seen: ResolvedValue, ctx: ExecutionContext) => void | Promise<void>)
    | undefined;
  /** How date labels are written (locale, 12-hour clock). */
  readonly labelsOf?: ((ctx: ExecutionContext) => ResolveLabelOptions | undefined) | undefined;
  readonly options?: Partial<ResolveOptions> | undefined;
  /** The tool's name (default `resolve_value`). */
  readonly name?: string | undefined;
  /** Replace the description the model reads. */
  readonly description?: string | undefined;
  /**
   * The calling model's capability profile. When its tools are prompted (or it cannot be held to a JSON schema),
   * loose argument forms are read too (see `readResolveArgs`).
   */
  readonly profile?: Pick<ModelCapabilityProfile, 'agentic'> | undefined;
}

/** True when a model with this profile may send loose tool arguments. @public */
export function looseArgumentsFrom(profile: Pick<ModelCapabilityProfile, 'agentic'> | undefined): boolean {
  const a = agenticOf(profile);
  return a.toolCalling !== 'native' || a.structured !== 'json_schema';
}

const KIND_ALIASES: Readonly<Record<string, ResolveValueKind>> = {
  datetime: 'date_time',
  date_time: 'date_time',
  'date-time': 'date_time',
  'date time': 'date_time',
  date: 'date',
  record: 'record',
  person: 'person',
  group: 'group',
  choice: 'choice',
};

/**
 * The tool's arguments, read strictly (as the schema says) or, when `loose`, also in the forms weaker models send:
 * the arguments as a JSON string or under `arguments`, a kind in another case or spelling, `normalized` for
 * `normalised`, and `text` / `phrase` / `value` for `words`. A kind it cannot read stays unread.
 * @public
 */
export function readResolveArgs(
  raw: Record<string, unknown>,
  loose: boolean,
): { kind?: ResolveValueKind; words: string; table?: string; field?: string; normalised?: string } {
  let args: Record<string, unknown> = raw;
  if (loose) {
    const inner = args['arguments'] ?? args['args'];
    if (typeof inner === 'string') {
      const j = jsonFromText(inner);
      if (j.ok && typeof j.value === 'object' && j.value !== null) args = j.value as Record<string, unknown>;
    } else if (typeof inner === 'object' && inner !== null && !Array.isArray(inner)) {
      args = inner as Record<string, unknown>;
    }
  }
  const str = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = args[k];
      if (typeof v === 'string' && (loose ? v.trim() !== '' : v !== '')) return loose ? v.trim() : v;
      if (loose && typeof v === 'number') return String(v);
    }
    return undefined;
  };
  const rawKind = args['kind'];
  let kind: ResolveValueKind | undefined;
  if (typeof rawKind === 'string') {
    if ((RESOLVE_VALUE_KINDS as readonly string[]).includes(rawKind)) kind = rawKind as ResolveValueKind;
    else if (loose) kind = KIND_ALIASES[rawKind.trim().toLowerCase()];
  }
  const words = loose ? str('words', 'text', 'phrase', 'value') ?? '' : typeof args['words'] === 'string' ? (args['words'] as string) : '';
  const table = str('table');
  const field = str('field');
  const normalised = loose ? str('normalised', 'normalized') : str('normalised');
  return {
    ...(kind !== undefined ? { kind } : {}),
    words,
    ...(table !== undefined ? { table } : {}),
    ...(field !== undefined ? { field } : {}),
    ...(normalised !== undefined ? { normalised } : {}),
  };
}

/** What the model reads for a resolution. @public */
export function resolutionText(r: Resolution, kind: string): string {
  if (r.kind === 'exact')
    return `Use ${r.value} (${r.label}) — use exactly this value, and tell the person what you understood: ${r.how}.`;
  if (r.kind === 'candidates') {
    const lines = r.candidates.map((c) => `- ${c.label} [${c.value}] — ${c.why}`).join('\n');
    const other =
      kind === 'date_time' || kind === 'date' ? '\nLet them give another time too.' : '';
    return `Not sure: ${r.reason}. Ask the person to pick one of these; do not choose for them:\n${lines}${other}`;
  }
  const next =
    kind === 'date_time' || kind === 'date'
      ? 'Ask the person when; do not guess a time.'
      : kind === 'choice'
        ? "Ask the person to pick from the field's choices; do not invent one."
        : 'Ask the person for a number or more detail; do not guess or type an id.';
  return `Nothing exact: ${r.reason}. ${next}`;
}

/**
 * The `resolve_value` tool: dispatches to the resolvers by kind, reports each exact value through `onSeen`, and
 * answers text the model reads (with the `Resolution` in `metadata.resolution`).
 * @public
 */
export function resolveValueTool(deps: ResolveValueDeps): Tool {
  const name = deps.name ?? RESOLVE_VALUE_TOOL;
  const loose = deps.profile !== undefined && looseArgumentsFrom(deps.profile);
  return weaveTool<Record<string, unknown>>({
    name,
    description: deps.description ?? RESOLVE_VALUE_DESCRIPTION,
    parameters: RESOLVE_VALUE_PARAMETERS as never,
    execute: async (rawArgs, ctx) => {
      const read = readResolveArgs(rawArgs ?? {}, loose);
      const kind = read.kind;
      const words = read.words;
      const str = (k: 'table' | 'field' | 'normalised'): string | undefined => read[k];
      if (kind === undefined)
        return {
          content: `kind must be one of ${RESOLVE_VALUE_KINDS.join(', ')}.${loose ? ` Call ${name} again with {"kind": "<one of those>", "words": "<the person's words>"}; if you do not know which, ask the person.` : ''}`,
          isError: true,
        };
      let table: string | undefined;
      let r: Resolution;
      if (kind === 'date_time' || kind === 'date') {
        r = resolveDateTime(
          {
            phrase: words,
            normalised: str('normalised'),
            now: deps.now(),
            zone: await deps.zoneOf(ctx),
            kind,
            labels: deps.labelsOf?.(ctx),
          },
          deps.options,
        );
      } else if (kind === 'choice') {
        table = str('table');
        const field = str('field');
        if (table === undefined || field === undefined)
          return { content: 'A choice needs table and field.', isError: true };
        const options = await deps.choicesOf?.(ctx, table, field);
        r =
          options === undefined || options.length === 0
            ? { kind: 'none', reason: `${table}.${field} has no choices the person can see` }
            : resolveChoice({ words, options, resolveOptions: deps.options });
      } else {
        table =
          kind === 'person' ? deps.personTable : kind === 'group' ? deps.groupTable : str('table');
        if (table === undefined)
          return {
            content:
              kind === 'record' ? 'A record needs table.' : `No ${kind} table is set up here.`,
            isError: true,
          };
        const ports = await deps.recordPortsFor(ctx);
        if (ports === undefined)
          return { content: 'Values are resolved only for a signed-in person.', isError: true };
        r = await resolveRecord({
          words,
          table,
          ports,
          context: { person: deps.personOf?.(ctx) },
          options: deps.options,
        });
      }
      if (r.kind === 'exact') {
        await deps.onSeen?.(
          {
            value: r.value,
            source: 'resolved',
            via: `${name}:${kind}`,
            kind,
            table: r.table ?? (kind === 'choice' ? table : undefined),
            label: r.label,
          },
          ctx,
        );
      }
      return { content: resolutionText(r, kind), metadata: { resolution: r } };
    },
  });
}
