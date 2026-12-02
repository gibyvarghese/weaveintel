// SPDX-License-Identifier: MIT
/**
 * Prompt bindings: a skill or agent linked to a prompt in the prompt library, instead of carrying its own text.
 *
 * The binding names the prompt by key, optionally pins one version, and says where each prompt variable comes from
 * (a field of the input, a value from the run context, or a fixed value). At run time `resolvePromptBinding` picks
 * the version through `@weaveintel/prompts` (a pin, else the prompt library's own choice: an experiment, the active
 * version, the latest published one) and renders it. Before publishing, `checkPromptBinding` says whether the prompt
 * exists, whether a pinned version is published, and whether every required variable is filled.
 *
 * A pin means exactly that version: when it is missing the binding is refused, never quietly moved to another.
 */
import type { PromptVariable } from '@weaveintel/core';
import {
  extractVariables,
  parsePromptVariables,
  renderWithOptions,
  resolvePromptRecordForExecution,
  type PromptRecordLike,
} from '@weaveintel/prompts';
import type { DefinitionProblem, PromptBinding } from './types.js';
import { readPath } from './util.js';

/** A prompt row with its versions and experiments, the shape `@weaveintel/prompts` resolves. */
export interface PromptSourceEntry {
  readonly prompt: PromptRecordLike;
  readonly versions?: Parameters<typeof resolvePromptRecordForExecution>[0]['versions'];
  readonly experiments?: Parameters<typeof resolvePromptRecordForExecution>[0]['experiments'];
}

/** Where prompts are read from. A host backs it with its prompt library, scoped to the tenant. */
export interface PromptSource {
  load(tenantId: string, promptKey: string): Promise<PromptSourceEntry | null>;
}

/** A prompt source over fixed entries, by prompt key (for tests, examples and packs). */
export function createInMemoryPromptSource(entries: Readonly<Record<string, PromptSourceEntry>>): PromptSource {
  return {
    async load(_tenantId, key) {
      return entries[key] ?? null;
    },
  };
}

/** What a binding renders with. */
export interface PromptBindingInputs {
  readonly tenantId: string;
  /** The input record or request the definition is run on. */
  readonly input?: unknown;
  /** Values the host provides (`tenant_name`, `user_name`, `today`). */
  readonly context?: Readonly<Record<string, unknown>>;
  /** Stable key for experiment assignment (the tenant, the user, the record). */
  readonly assignmentKey?: string;
}

/** The rendered prompt, or why it could not be. */
export type ResolvedPromptBinding =
  | {
      readonly ok: true;
      readonly text: string;
      readonly prompt: string;
      readonly version: string;
      /** How the version was chosen: `pinned`, or the prompt library's own reason. */
      readonly selectedBy: 'pinned' | 'experiment' | 'active_flag' | 'latest_published' | 'base_prompt' | 'requested_version';
    }
  | { readonly ok: false; readonly code: 'PROMPT_NOT_FOUND' | 'VERSION_NOT_FOUND' | 'MISSING_VARIABLE' | 'RENDER_FAILED'; readonly message: string };

const isTruthy = (v: unknown): boolean => v === true || v === 1 || v === '1';

function pinnedRow(entry: PromptSourceEntry, version: string) {
  return (entry.versions ?? []).find((v) => v.prompt_id === entry.prompt.id && v.version === version && (v.enabled === undefined || isTruthy(v.enabled)));
}

/** The variables a prompt record declares, or (when it declares none) the ones its template uses, all required. */
function declaredVariables(record: PromptRecordLike): PromptVariable[] {
  const declared = parsePromptVariables(record.variables);
  if (declared.length > 0) return declared;
  return extractVariables(record.template ?? '').map((name) => ({ name, type: 'string', required: true }));
}

/** Fill the bound variables. Unbound ones are left for the template's own defaults. */
export function bindPromptValues(binding: PromptBinding, inputs: Omit<PromptBindingInputs, 'tenantId'>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, source] of Object.entries(binding.variables ?? {})) {
    let v: unknown;
    if ('value' in source) v = source.value;
    else if (source.from === 'input') v = readPath(inputs.input, source.path);
    else v = inputs.context?.[source.key];
    if (v !== undefined && v !== null) out[name] = typeof v === 'object' ? JSON.stringify(v) : v;
  }
  return out;
}

/** Pick the prompt version a binding uses and render it. */
export async function resolvePromptBinding(binding: PromptBinding, source: PromptSource, inputs: PromptBindingInputs): Promise<ResolvedPromptBinding> {
  const entry = await source.load(inputs.tenantId, binding.prompt);
  if (!entry) return { ok: false, code: 'PROMPT_NOT_FOUND', message: `There is no prompt ${binding.prompt}.` };
  let record: PromptRecordLike;
  let version: string;
  let selectedBy: Extract<ResolvedPromptBinding, { ok: true }>['selectedBy'];
  if (binding.version !== undefined) {
    const row = pinnedRow(entry, binding.version);
    if (!row) return { ok: false, code: 'VERSION_NOT_FOUND', message: `Prompt ${binding.prompt} has no version ${binding.version}.` };
    const r = resolvePromptRecordForExecution({ prompt: entry.prompt, versions: [row], options: { requestedVersion: binding.version } });
    record = r.record;
    version = binding.version;
    selectedBy = 'pinned';
  } else {
    const r = resolvePromptRecordForExecution({
      prompt: entry.prompt,
      ...(entry.versions ? { versions: entry.versions } : {}),
      ...(entry.experiments ? { experiments: entry.experiments } : {}),
      options: { assignmentKey: inputs.assignmentKey ?? `${inputs.tenantId}:${binding.prompt}` },
    });
    record = r.record;
    version = r.meta.resolvedVersion;
    selectedBy = r.meta.selectedBy;
  }
  const variables = declaredVariables(record);
  const values = bindPromptValues(binding, inputs);
  const missing = variables.filter((v) => v.required && values[v.name] === undefined && v.defaultValue === undefined).map((v) => v.name);
  if (missing.length > 0) {
    return { ok: false, code: 'MISSING_VARIABLE', message: `Prompt ${binding.prompt} needs ${missing.join(', ')}, and the run did not provide ${missing.length === 1 ? 'it' : 'them'}.` };
  }
  try {
    const text = renderWithOptions(record.template ?? '', variables, values).text;
    return { ok: true, text, prompt: binding.prompt, version, selectedBy };
  } catch (err) {
    return { ok: false, code: 'RENDER_FAILED', message: `Prompt ${binding.prompt} could not be rendered: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/**
 * Check a binding against the prompt library: the prompt exists, a pinned version exists and is published, every
 * required variable is bound (or has a default), and nothing is bound that the prompt does not use.
 */
export async function checkPromptBinding(binding: PromptBinding, source: PromptSource, tenantId: string, path = '/prompt'): Promise<DefinitionProblem[]> {
  const entry = await source.load(tenantId, binding.prompt);
  if (!entry) return [{ path: `${path}/prompt`, message: `There is no prompt ${binding.prompt}.`, blocks: 'publish' }];
  const problems: DefinitionProblem[] = [];
  let record = entry.prompt;
  if (binding.version !== undefined) {
    const row = pinnedRow(entry, binding.version);
    if (!row) return [{ path: `${path}/version`, message: `Prompt ${binding.prompt} has no version ${binding.version}.`, blocks: 'publish' }];
    if ((row.status ?? 'published') !== 'published') {
      problems.push({ path: `${path}/version`, message: `Version ${binding.version} of prompt ${binding.prompt} is ${row.status}, not published.`, blocks: 'publish' });
    }
    record = resolvePromptRecordForExecution({ prompt: entry.prompt, versions: [row], options: { requestedVersion: binding.version } }).record;
  } else {
    record = resolvePromptRecordForExecution({ prompt: entry.prompt, ...(entry.versions ? { versions: entry.versions } : {}) }).record;
  }
  const variables = declaredVariables(record);
  const bound = new Set(Object.keys(binding.variables ?? {}));
  for (const v of variables) {
    if (v.required && v.defaultValue === undefined && !bound.has(v.name)) {
      problems.push({ path: `${path}/variables/${v.name}`, message: `Prompt ${binding.prompt} needs ${v.name}: say where it comes from.`, blocks: 'publish' });
    }
  }
  const known = new Set(variables.map((v) => v.name));
  for (const name of bound) {
    if (!known.has(name)) problems.push({ path: `${path}/variables/${name}`, message: `Prompt ${binding.prompt} does not use ${name}.`, blocks: 'warning' });
  }
  return problems;
}
