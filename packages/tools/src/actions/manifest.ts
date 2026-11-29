// SPDX-License-Identifier: MIT
/**
 * The MCP manifest builder: a catalogue of governed actions as the tools an outside assistant sees.
 *
 * One catalogue feeds every surface. The same entries (and the same rows) that give an in-app
 * assistant its tools give the MCP door its manifest: one MCP tool per governed action, each naming
 * the OAuth scopes a caller's token must carry. The result plugs straight into `weaveMcpEndpoint`
 * (`endpointTools`), which lists a tool only to a token with its scopes and answers a call without them
 * with the `insufficient_scope` step-up challenge.
 *
 * Scope rules, so the door never opens wider than the catalogue says:
 * - The host says which scopes each risk tier needs (required; `[]` opens a tier to any signed-in caller).
 * - A row's scopes are **added** to its tier's scopes, never used instead of them.
 * - Actions whose names start with a `neverExpose` prefix are never on the door, whatever a row says.
 * - Every call still runs through the host's dispatch path as the caller (see the adapter).
 */
import type { JsonSchema } from '@weaveintel/core';
import {
  assertScopeToken,
  manifestHash,
  missingScopes,
  type McpEndpointTool,
  type McpTool,
  type McpToolAnnotations,
  type McpToolResult,
} from '@weaveintel/mcp-server';
import {
  ActionToolConfigError,
  planActionTools,
  toolFromBinding,
  type ActionToolBinding,
  type ActionToolOptions,
  type ActionToolSelection,
} from './adapter.js';
import {
  ACTION_RISK_TIERS,
  ACTION_TOOL_KIND,
  type ActionCatalogEntryLike,
  type ActionRiskTier,
  type ActionToolSkip,
} from './types.js';

/** The `_meta` key an action tool's action name, version and tier are published under. */
export const ACTION_TOOL_META_KEY = 'io.weaveintel/action';

/** Which scopes a tool needs: one list per risk tier, or a function of the entry. */
export type ActionScopePolicy =
  | Readonly<Record<ActionRiskTier, readonly string[]>>
  | ((entry: ActionCatalogEntryLike) => readonly string[]);

/** How the manifest is built. */
export interface ActionManifestOptions extends Omit<ActionToolOptions, 'surface'>, ActionToolSelection {
  /** Required. The scopes each tool needs on the MCP door. */
  readonly scopes: ActionScopePolicy;
  /** Action-name prefixes that never go on the MCP door (e.g. credential actions a person must run). */
  readonly neverExpose?: readonly string[];
}

/** One tool on the door: what a `cfg_mcp_tool`-style row would hold. */
export interface ActionManifestEntry {
  readonly toolName: string;
  readonly action: string;
  readonly actionVersion: string;
  readonly riskTier: ActionRiskTier;
  /** Every scope a caller's token must carry for this tool. */
  readonly scopes: readonly string[];
  /** The tool as an MCP client sees it. */
  readonly tool: McpTool;
}

/** A built manifest. */
export interface ActionManifest {
  readonly entries: readonly ActionManifestEntry[];
  /** Ready for `weaveMcpEndpoint({ tools })`. */
  readonly endpointTools: readonly McpEndpointTool[];
  /** The manifest hash of every tool on the door (what a caller holding every scope sees). */
  readonly hash: string;
  /** Entries and rows that did not become tools, with the reason. */
  readonly skipped: readonly ActionToolSkip[];
  /** The tools a token with these scopes is shown, and the hash of that list. */
  visibleTo(granted: readonly string[]): { readonly tools: McpTool[]; readonly hash: string };
}

function annotationsFor(binding: ActionToolBinding): McpToolAnnotations {
  const { overlay } = binding.entry;
  const tier = overlay.riskTier;
  return {
    ...(overlay.ui?.label ? { title: overlay.ui.label } : {}),
    readOnlyHint: tier === 'read',
    destructiveHint: tier === 'destructive',
    idempotentHint: tier === 'read' || overlay.idempotencyClass === 'idempotent',
    openWorldHint: tier === 'external',
  };
}

function mcpToolFor(binding: ActionToolBinding): McpTool {
  const { descriptor, overlay } = binding.entry;
  const output = descriptor.outputSchema as JsonSchema | undefined;
  return {
    name: binding.toolName,
    ...(overlay.ui?.label ? { title: overlay.ui.label } : {}),
    description: binding.description,
    inputSchema: binding.parameters as Record<string, unknown>,
    ...(output && output.type === 'object' ? { outputSchema: output as Record<string, unknown> } : {}),
    annotations: annotationsFor(binding),
    _meta: {
      [ACTION_TOOL_META_KEY]: { action: binding.action, version: binding.actionVersion, riskTier: overlay.riskTier },
    },
  };
}

function tierScopes(policy: ActionScopePolicy, entry: ActionCatalogEntryLike): readonly string[] {
  if (typeof policy === 'function') return policy(entry);
  return policy[entry.overlay.riskTier];
}

function checkPolicy(policy: ActionScopePolicy): void {
  if (typeof policy === 'function') return;
  if (!policy || typeof policy !== 'object') {
    throw new ActionToolConfigError('buildActionManifest needs a scope policy: the scopes each risk tier needs');
  }
  for (const tier of ACTION_RISK_TIERS) {
    const list = policy[tier];
    if (!Array.isArray(list)) {
      throw new ActionToolConfigError(`the scope policy names no scopes for "${tier}"; pass [] to open it to any signed-in caller`);
    }
    for (const s of list) {
      try {
        assertScopeToken(s);
      } catch {
        throw new ActionToolConfigError(`the scope policy has an invalid scope for "${tier}": ${JSON.stringify(s)}`);
      }
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Build the MCP manifest for a catalogue: one tool per governed action, each with its scopes and a
 * handler that runs the call through the host's dispatch path as the caller.
 */
export function buildActionManifest(
  entries: readonly ActionCatalogEntryLike[],
  options: ActionManifestOptions,
): ActionManifest {
  if (!options || typeof options.dispatch !== 'function') {
    throw new ActionToolConfigError('buildActionManifest needs a dispatch function');
  }
  checkPolicy(options.scopes);
  const neverExpose = options.neverExpose ?? [];
  const { bindings, skipped: planSkipped } = planActionTools(entries, options);
  const skipped: ActionToolSkip[] = [...planSkipped];
  const built: ActionManifestEntry[] = [];
  const endpointTools: McpEndpointTool[] = [];

  for (const binding of bindings) {
    const { action } = binding;
    if (neverExpose.some((prefix) => action === prefix || action.startsWith(prefix.endsWith('.') ? prefix : `${prefix}.`))) {
      skipped.push({ action, reason: 'the action is never exposed to outside assistants' });
      continue;
    }
    if (binding.row?.exposed === false) {
      skipped.push({ action, reason: 'the row keeps it off the MCP door' });
      continue;
    }
    let scopes: string[];
    try {
      const base = tierScopes(options.scopes, binding.entry);
      if (!Array.isArray(base)) throw new Error('the scope policy gave no list');
      scopes = [];
      for (const s of [...base, ...(binding.row?.scopes ?? [])]) {
        assertScopeToken(s);
        if (!scopes.includes(s)) scopes.push(s);
      }
    } catch (err) {
      skipped.push({ action, reason: `its scopes are not valid OAuth scopes (${err instanceof Error ? err.message : String(err)})` });
      continue;
    }

    const tool = mcpToolFor(binding);
    const coreTool = toolFromBinding(binding, { ...options, surface: 'mcp' });
    const hasOutputSchema = tool.outputSchema !== undefined;
    built.push({
      toolName: binding.toolName,
      action,
      actionVersion: binding.actionVersion,
      riskTier: binding.entry.overlay.riskTier,
      scopes,
      tool,
    });
    endpointTools.push({
      tool,
      scopes,
      handler: async (call): Promise<McpToolResult> => {
        const out = await coreTool.invoke(call.ctx, { name: binding.toolName, arguments: { ...call.args } });
        const meta = out.metadata ?? {};
        const result = meta['result'];
        return {
          content: [{ type: 'text', text: out.content }],
          ...(out.isError ? { isError: true } : {}),
          ...(!out.isError && hasOutputSchema && isPlainObject(result) ? { structuredContent: result } : {}),
          _meta: {
            [ACTION_TOOL_META_KEY]: {
              kind: ACTION_TOOL_KIND,
              action,
              version: binding.actionVersion,
              ...(meta['refusal'] ? { refusal: meta['refusal'] } : {}),
              ...(meta['status'] ? { status: meta['status'] } : {}),
            },
          },
        };
      },
    });
  }

  const allTools = built.map((e) => e.tool);
  return {
    entries: built,
    endpointTools,
    hash: manifestHash(allTools),
    skipped,
    visibleTo(granted: readonly string[]) {
      const tools = built.filter((e) => missingScopes(e.scopes, granted).length === 0).map((e) => e.tool);
      return { tools, hash: manifestHash(tools) };
    },
  };
}
