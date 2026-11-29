// SPDX-License-Identifier: MIT
/**
 * The action-to-tool adapter: one governed action becomes one model tool.
 *
 * A host has a catalogue of governed actions and one path every action runs through (its dispatch
 * spine: permission, approval, audit). This adapter turns catalogue entries into ordinary `Tool`s a
 * model can call, without giving the model any path around the spine:
 *
 * - The tool's action and version are fixed when the tool is built. A model chooses only the params.
 * - Each call goes to the host's {@link ActionDispatch} with the caller's own context, untouched. The
 *   host builds the actor from that context, never from the arguments, so a call can do only what the
 *   caller may do. The adapter decides nothing about permission; it cannot widen it.
 * - A context with no caller is refused before anything is dispatched.
 * - A refusal from the spine comes back as a tool error the model can read; nothing throws.
 *
 * The schema comes from the action descriptor, the description from the overlay's model hint, and the
 * tool name is provider-safe (no dots), so the same tool works on every model provider.
 */
import type { ExecutionContext, JsonSchema, Tool, ToolInput, ToolOutput, ToolRiskLevel } from '@weaveintel/core';
import {
  ACTION_TOOL_KIND,
  type ActionCallSurface,
  type ActionCatalogEntryLike,
  type ActionDispatch,
  type ActionOutcome,
  type ActionRiskTier,
  type ActionToolRow,
  type ActionToolSkip,
} from './types.js';
import { actionToolName, isProviderSafeToolName } from './names.js';

/** Thrown when an entry or row cannot become a tool (a configuration problem, found at build time). */
export class ActionToolConfigError extends Error {
  public override readonly name = 'ActionToolConfigError';
}

/** How an action tool calls the host and reads its answer. */
export interface ActionToolOptions {
  /** Required. Runs one call through the host's dispatch path, as the caller. */
  readonly dispatch: ActionDispatch;
  /** Where calls come in. Default `internal` (an in-app assistant). Use `mcp` for the MCP door, `ui` for buttons. */
  readonly surface?: ActionCallSurface;
  /**
   * Whether a context identifies a caller. A call without one is refused with `NO_CALLER` before
   * anything is dispatched. Default: the context names a tenant.
   */
  readonly hasCaller?: (ctx: ExecutionContext) => boolean;
  /** Makes the per-call id handed to the dispatch path. Default `crypto.randomUUID()`. */
  readonly newCallId?: () => string;
  /** Turns a result into the text the model reads. Default: strings as they are, anything else as JSON. */
  readonly formatResult?: (result: unknown) => string;
  /** The longest result text handed back; longer text is cut with a note. Default 20 000 characters. */
  readonly maxResultChars?: number;
}

/** One action resolved to the tool it becomes, before any surface is chosen. */
export interface ActionToolBinding {
  readonly toolName: string;
  readonly action: string;
  /** The range dispatched: the row's, or exactly the described version. */
  readonly actionVersion: string;
  readonly description: string;
  readonly parameters: JsonSchema;
  readonly entry: ActionCatalogEntryLike;
  /** The catalogue row that configured it, when there is one. */
  readonly row?: ActionToolRow | undefined;
}

/** Which entries become tools. */
export interface ActionToolSelection {
  /** Catalogue rows of kind `action`, matched to entries by action name. */
  readonly rows?: readonly ActionToolRow[];
  /** `all` (default): every entry becomes a tool, rows adjust them. `rows`: only entries a row names. */
  readonly select?: 'all' | 'rows';
  /** Offer deprecated actions too. Default false. */
  readonly includeDeprecated?: boolean;
}

const RISK_LEVEL: Readonly<Record<ActionRiskTier, ToolRiskLevel>> = Object.freeze({
  read: 'read-only',
  write: 'write',
  destructive: 'destructive',
  external: 'external-side-effect',
});

/** The tool risk level for an action risk tier. */
export function toolRiskLevelOf(tier: ActionRiskTier): ToolRiskLevel {
  return Object.prototype.hasOwnProperty.call(RISK_LEVEL, tier) ? RISK_LEVEL[tier] : 'destructive';
}

const EMPTY_PARAMS: JsonSchema = Object.freeze({ type: 'object', properties: {} });
const APPROVAL_NOTE =
  'A person may need to approve this before it runs; if so, the answer says it is waiting for approval.';

function compareVersions(a: string, b: string): number {
  const parse = (v: string): { nums: number[]; pre: string } => {
    const [core = '', pre = ''] = v.split('-', 2);
    return { nums: core.split('.').map((n) => Number.parseInt(n, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.nums.length, y.nums.length); i++) {
    const d = (x.nums[i] ?? 0) - (y.nums[i] ?? 0);
    if (d !== 0) return d;
  }
  if (x.pre === y.pre) return 0;
  if (x.pre === '') return 1;
  if (y.pre === '') return -1;
  return x.pre < y.pre ? -1 : 1;
}

function describe(entry: ActionCatalogEntryLike, row: ActionToolRow | undefined): string | undefined {
  const base = (row?.description ?? entry.overlay.llmHint ?? entry.descriptor.summary ?? '').trim();
  if (base.length === 0) return undefined;
  const notes: string[] = [];
  if (entry.overlay.hitlPolicyRef !== undefined) notes.push(APPROVAL_NOTE);
  const dep = entry.overlay.deprecated;
  if (dep) notes.push(`Deprecated since ${dep.since}${dep.migrateTo ? `; use ${dep.migrateTo} instead` : ''}.`);
  return notes.length > 0 ? `${base}\n\n${notes.join(' ')}` : base;
}

/**
 * Resolve one entry (and its optional row) to the tool it becomes, or say why it cannot be one.
 * Pure: no tool is built and nothing is called.
 */
export function bindActionTool(
  entry: ActionCatalogEntryLike,
  row?: ActionToolRow,
): { binding: ActionToolBinding } | { skip: ActionToolSkip } {
  const action = entry?.descriptor?.name;
  if (typeof action !== 'string' || action.length === 0) {
    return { skip: { action: String(action), reason: 'the entry has no action name' } };
  }
  const skip = (reason: string) => ({ skip: { action, reason } });
  if (row) {
    if (row.kind !== ACTION_TOOL_KIND) return skip(`the row is of kind "${String(row.kind)}", not "${ACTION_TOOL_KIND}"`);
    if (row.action !== action) return skip(`the row is about "${row.action}", not this action`);
    if (row.enabled === false) return skip('the row switches the tool off');
  }
  if (entry.descriptor.streaming === true) return skip('the action streams, and a tool call returns one answer');
  if (!entry.overlay || !Object.prototype.hasOwnProperty.call(RISK_LEVEL, entry.overlay.riskTier)) return skip('the action has no known risk tier');
  const toolName = row?.name ?? actionToolName(action);
  if (!isProviderSafeToolName(toolName)) {
    return skip(`the tool name "${toolName}" is not accepted by every model provider (a letter, then letters, digits, _ or -, at most 64)`);
  }
  const description = describe(entry, row);
  if (description === undefined) return skip('the action has no model-facing description (no hint, summary or row description)');
  const input = entry.descriptor.inputSchema;
  if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) {
    return skip('the action input schema is not a JSON Schema object');
  }
  const parameters: JsonSchema = input ? (input as JsonSchema) : EMPTY_PARAMS;
  if (parameters.type !== undefined && parameters.type !== 'object') {
    return skip(`the action input schema is of type "${String(parameters.type)}"; tool arguments are an object`);
  }
  const actionVersion = row?.actionVersion ?? entry.descriptor.version;
  if (typeof actionVersion !== 'string' || actionVersion.length === 0) return skip('the action has no version');
  return { binding: { toolName, action, actionVersion, description, parameters, entry, ...(row ? { row } : {}) } };
}

/**
 * Resolve a catalogue to tool bindings: the highest version of each action, adjusted by its row, with
 * name clashes refused (the later one is skipped, with the reason). Pure.
 */
export function planActionTools(
  entries: readonly ActionCatalogEntryLike[],
  selection: ActionToolSelection = {},
): { bindings: ActionToolBinding[]; skipped: ActionToolSkip[] } {
  const skipped: ActionToolSkip[] = [];
  const rows = new Map<string, ActionToolRow>();
  for (const row of selection.rows ?? []) {
    if (!row || row.kind !== ACTION_TOOL_KIND) continue;
    if (rows.has(row.action)) {
      skipped.push({ action: row.action, reason: 'a second row for the same action was ignored' });
      continue;
    }
    rows.set(row.action, row);
  }

  const latest = new Map<string, ActionCatalogEntryLike>();
  for (const entry of entries) {
    const name = entry?.descriptor?.name;
    if (typeof name !== 'string') continue;
    const have = latest.get(name);
    if (!have || compareVersions(entry.descriptor.version, have.descriptor.version) > 0) latest.set(name, entry);
  }

  const bindings: ActionToolBinding[] = [];
  const byToolName = new Map<string, string>();
  for (const name of [...latest.keys()].sort()) {
    const entry = latest.get(name)!;
    const row = rows.get(name);
    if (selection.select === 'rows' && !row) continue;
    if (entry.overlay?.deprecated && !selection.includeDeprecated) {
      skipped.push({ action: name, reason: 'the action is deprecated' });
      continue;
    }
    const result = bindActionTool(entry, row);
    if ('skip' in result) {
      skipped.push(result.skip);
      continue;
    }
    const clash = byToolName.get(result.binding.toolName);
    if (clash !== undefined) {
      skipped.push({
        action: name,
        reason: `its tool name "${result.binding.toolName}" is already used by "${clash}"; give one of them a name in its row`,
      });
      continue;
    }
    byToolName.set(result.binding.toolName, name);
    bindings.push(result.binding);
  }
  for (const action of rows.keys()) {
    if (!latest.has(action)) skipped.push({ action, reason: 'the row names an action the catalogue does not have' });
  }
  return { bindings, skipped };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defaultCallId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function defaultFormat(result: unknown): string {
  if (result === undefined) return 'Done.';
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

function refused(binding: ActionToolBinding, code: string, message: string, details?: unknown): ToolOutput {
  return {
    content: `${code}: ${message}`,
    isError: true,
    metadata: {
      kind: ACTION_TOOL_KIND,
      action: binding.action,
      actionVersion: binding.actionVersion,
      refusal: code,
      ...(details === undefined ? {} : { details }),
    },
  };
}

/** Build the tool for one binding (see {@link planActionTools}). */
export function toolFromBinding(binding: ActionToolBinding, options: ActionToolOptions): Tool {
  if (!options || typeof options.dispatch !== 'function') {
    throw new ActionToolConfigError(`action tool "${binding.toolName}" needs a dispatch function`);
  }
  const surface = options.surface ?? 'internal';
  const hasCaller = options.hasCaller ?? ((ctx: ExecutionContext) => typeof ctx?.tenantId === 'string' && ctx.tenantId.length > 0);
  const newCallId = options.newCallId ?? defaultCallId;
  const format = options.formatResult ?? defaultFormat;
  const maxChars = options.maxResultChars ?? 20_000;
  const { entry } = binding;
  const tier = entry.overlay.riskTier;
  const namespace = binding.action.split('.', 1)[0] ?? binding.action;

  return {
    schema: {
      name: binding.toolName,
      description: binding.description,
      parameters: binding.parameters,
      ...(entry.descriptor.outputSchema ? { returns: entry.descriptor.outputSchema as JsonSchema } : {}),
      requiresApproval: entry.overlay.hitlPolicyRef !== undefined,
      riskLevel: toolRiskLevelOf(tier),
      tags: [ACTION_TOOL_KIND, `action:${binding.action}`, `tier:${tier}`, `namespace:${namespace}`],
    },
    async invoke(ctx: ExecutionContext, input: ToolInput): Promise<ToolOutput> {
      let callerKnown = false;
      try {
        callerKnown = hasCaller(ctx);
      } catch {
        callerKnown = false;
      }
      if (!callerKnown) return refused(binding, 'NO_CALLER', 'this call has no identified caller, so nothing was run');
      if (ctx.signal?.aborted) return refused(binding, 'CANCELLED', 'the call was cancelled before it ran');
      const args = input?.arguments ?? {};
      if (!isPlainObject(args)) return refused(binding, 'INVALID_PARAMS', 'the arguments must be a JSON object');

      let outcome: ActionOutcome;
      try {
        outcome = await options.dispatch({
          toolName: binding.toolName,
          action: binding.action,
          actionVersion: binding.actionVersion,
          params: Object.freeze({ ...args }),
          ctx,
          surface,
          callId: newCallId(),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return refused(binding, 'DISPATCH_FAILED', message || 'the action could not be run');
      }
      if (!outcome || typeof outcome !== 'object') {
        return refused(binding, 'DISPATCH_FAILED', 'the dispatch path gave no answer');
      }
      if (outcome.ok !== true) {
        return refused(binding, String(outcome.code || 'REFUSED'), String(outcome.message || 'the action was refused'), outcome.details);
      }
      let text = format(outcome.result);
      if (text.length > maxChars) text = `${text.slice(0, maxChars)}\n[cut at ${maxChars} characters]`;
      if (outcome.status && outcome.status !== 'done') text = `${outcome.status}: ${text}`;
      return {
        content: text,
        metadata: {
          kind: ACTION_TOOL_KIND,
          action: binding.action,
          actionVersion: binding.actionVersion,
          ...(outcome.status ? { status: outcome.status } : {}),
          ...(outcome.result === undefined ? {} : { result: outcome.result }),
        },
      };
    },
  };
}

/**
 * One governed action as one model tool. Throws {@link ActionToolConfigError} when the entry cannot
 * be a tool (it streams, has no description, its name is not provider-safe, …).
 */
export function actionTool(entry: ActionCatalogEntryLike, options: ActionToolOptions & { readonly row?: ActionToolRow }): Tool {
  const result = bindActionTool(entry, options.row);
  if ('skip' in result) throw new ActionToolConfigError(`action "${result.skip.action}" cannot be a tool: ${result.skip.reason}`);
  return toolFromBinding(result.binding, options);
}

/**
 * A catalogue as model tools: the highest version of each action, adjusted by its row. Entries that
 * cannot be tools are left out and listed in `skipped` with the reason; nothing throws for bad data.
 */
export function actionTools(
  entries: readonly ActionCatalogEntryLike[],
  options: ActionToolOptions & ActionToolSelection,
): { tools: Tool[]; skipped: ActionToolSkip[] } {
  const { bindings, skipped } = planActionTools(entries, options);
  return { tools: bindings.map((b) => toolFromBinding(b, options)), skipped };
}
