// SPDX-License-Identifier: MIT
/**
 * The shapes an action tool is built from and the port it calls.
 *
 * An **action** is a governed thing a platform can do (create a record, approve a change, send a
 * notice). An action catalogue describes each one: its name, version, input and output contracts, and
 * the governance labels on it (risk tier, idempotency, approval policy, a hint for models). The
 * catalogue types below mirror the action-plane wire types (a descriptor joined with its overlay) as
 * plain structural types, so this package depends on no action-plane library: any catalogue that
 * produces this shape works, and a richer catalogue entry is accepted as it is.
 *
 * The port, {@link ActionDispatch}, is how a tool call reaches the platform. The host implements it by
 * handing the call to its own dispatch path (its "action spine"), which decides on behalf of the
 * caller whether the call is allowed, needs approval, or is refused. The tool never decides that.
 */
import type { ExecutionContext } from '@weaveintel/core';

/** How sensitive an action is: reads, changes data, removes data, or reaches outside. */
export type ActionRiskTier = 'read' | 'write' | 'destructive' | 'external';

/** The risk tiers, least sensitive first. */
export const ACTION_RISK_TIERS: readonly ActionRiskTier[] = Object.freeze(['read', 'write', 'destructive', 'external']);

/** How an action behaves when retried. */
export type ActionIdempotencyClass = 'idempotent' | 'keyed' | 'unsafe';

/** What the provider of an action says about it. */
export interface ActionDescriptorLike {
  /** The dotted action name, e.g. `sw.records.update`. */
  readonly name: string;
  /** The concrete version of this action, e.g. `1.4.0`. */
  readonly version: string;
  /** Which kind of provider runs it (carried through, not interpreted). */
  readonly providerKind?: string | undefined;
  /** JSON Schema for the params. Absent: the action takes no declared input. */
  readonly inputSchema?: Readonly<Record<string, unknown>> | undefined;
  /** JSON Schema for the result. */
  readonly outputSchema?: Readonly<Record<string, unknown>> | undefined;
  /** True when dispatching opens a stream. A streaming action is not offered as a tool. */
  readonly streaming?: boolean | undefined;
  /** A one-line summary from the provider. */
  readonly summary?: string | undefined;
}

/** The governance labels the platform puts on an action. */
export interface ActionOverlayLike {
  readonly action?: string | undefined;
  readonly riskTier: ActionRiskTier;
  readonly idempotencyClass?: ActionIdempotencyClass | undefined;
  /** Names the approval policy. Its presence means an approval may be asked for at dispatch. */
  readonly hitlPolicyRef?: string | undefined;
  /** What the action does and when to use it, written for a model. */
  readonly llmHint?: string | undefined;
  readonly ui?:
    | {
        readonly label?: string | undefined;
        readonly icon?: string | undefined;
        readonly confirm?: string | undefined;
        readonly danger?: boolean | undefined;
      }
    | undefined;
  readonly deprecated?: { readonly since: string; readonly migrateTo?: string | undefined; readonly note?: string | undefined } | undefined;
}

/** One catalogue entry: what the provider says, joined with the platform's governance labels. */
export interface ActionCatalogEntryLike {
  readonly descriptor: ActionDescriptorLike;
  readonly overlay: ActionOverlayLike;
}

/** The tool kind that runs a governed action. A catalogue row with this kind names an action. */
export const ACTION_TOOL_KIND = 'action' as const;

/**
 * One catalogue row of kind `action`: configuration as data, written by a person or by an assistant.
 * Every field but `action` is optional. A row can rename the tool, rewrite its description, add scopes
 * or switch it off. It can never make the action reach further than the action itself does.
 */
export interface ActionToolRow {
  readonly kind: typeof ACTION_TOOL_KIND;
  /** The dotted action name the row is about. */
  readonly action: string;
  /** The version range to dispatch. Default: exactly the version the tool was described from. */
  readonly actionVersion?: string | undefined;
  /** The tool name to show models. Must be provider-safe. Default: derived from the action name. */
  readonly name?: string | undefined;
  /** The model-facing description. Default: the overlay's hint, then the provider's summary. */
  readonly description?: string | undefined;
  /** Extra scopes a caller's token must carry for this tool on the MCP door. Added to the tier's scopes, never instead of them. */
  readonly scopes?: readonly string[] | undefined;
  /** False switches the tool off. Default true. */
  readonly enabled?: boolean | undefined;
  /** False keeps the tool off the MCP door while leaving it for in-app use. Default true. */
  readonly exposed?: boolean | undefined;
}

/** Where a call came in, in the action plane's words. */
export type ActionCallSurface = 'ui' | 'rpc' | 'mcp' | 'a2a' | 'internal';

/** One tool call, as handed to the host's dispatch path. */
export interface ActionCall {
  /** The tool name the model used. */
  readonly toolName: string;
  /** The dotted action name. Fixed by the tool: a model cannot pick another action. */
  readonly action: string;
  /** The version range to dispatch. Fixed by the tool. */
  readonly actionVersion: string;
  /** The arguments the model supplied, as the action's params. The spine validates them. */
  readonly params: Readonly<Record<string, unknown>>;
  /**
   * The caller's context, exactly as the tool received it. The host builds the actor from this, never
   * from `params`: who is calling comes from what the host verified.
   */
  readonly ctx: ExecutionContext;
  /** Where the call came in. */
  readonly surface: ActionCallSurface;
  /** A fresh id for this call, usable as the idempotency key. */
  readonly callId: string;
}

/** What the host's dispatch path answered. */
export type ActionOutcome =
  | {
      readonly ok: true;
      /** The action's result. */
      readonly result?: unknown;
      /** An optional status word, e.g. `done`, `held` (waiting for approval), `queued`. */
      readonly status?: string | undefined;
    }
  | {
      readonly ok: false;
      /** The refusal code, e.g. `FORBIDDEN`, `STEP_UP_REQUIRED`, `INVALID_PARAMS`. */
      readonly code: string;
      /** A sentence the model and the person can read. */
      readonly message: string;
      readonly details?: unknown;
    };

/** The port a host implements: run one call through its own dispatch path, as the caller. */
export type ActionDispatch = (call: ActionCall) => Promise<ActionOutcome>;

/** Why an entry or row did not become a tool. */
export interface ActionToolSkip {
  readonly action: string;
  readonly reason: string;
}
