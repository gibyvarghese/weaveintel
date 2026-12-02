// SPDX-License-Identifier: MIT
/**
 * @weaveintel/routing — What a route needs of a model as an agent
 *
 * A route for agent work can say "only models that call tools natively", "only models I can ask to think", "only
 * models that can be held to a JSON schema". Those minimums are checked against each model's capability profile
 * (`profile.agentic`, read with `agenticOf`, which fails closed: a model with no agent profile is the weakest
 * agent and meets no minimum beyond it). Nothing here looks at a model's name.
 */

import { agenticOf } from '@weaveintel/core';
import type { AgenticProfile, ModelCapabilityProfile } from '@weaveintel/core';

/** Agent minimums a route or a request may require. Every field is optional; an empty object requires nothing. */
export interface AgenticNeeds {
  /** At least this way of calling tools (`native` > `prompted` > `none`). */
  readonly toolCalling?: 'native' | 'prompted';
  /** At least this structured output (`json_schema` > `json_object` > `prompted`). */
  readonly structured?: 'json_schema' | 'json_object';
  /** The model's thinking can be asked for (its reasoning control is not `none`). */
  readonly reasoning?: boolean;
  /** Earlier reasoning can be handed back (signed replay), for long tool loops that rely on it. */
  readonly signedReasoning?: boolean;
  readonly parallelToolCalls?: boolean;
  readonly forcedToolChoice?: boolean;
  /** At least this many tools handled well in one request. */
  readonly minToolBudget?: number;
  /** At least this measured agent grade (0..1). A model with no grade does not meet it. */
  readonly minAgentGrade?: number;
  /** Tools the provider must run itself. */
  readonly serverTools?: readonly NonNullable<AgenticProfile['serverTools']>[number][];
}

const TOOL_RANK = { none: 0, prompted: 1, native: 2 } as const;
const STRUCT_RANK = { prompted: 0, json_object: 1, json_schema: 2 } as const;

/** What the model lacks, as short plain phrases. Empty when it meets every need. */
export function agenticShortfall(profile: Pick<ModelCapabilityProfile, 'agentic'> | undefined, needs: AgenticNeeds | undefined): string[] {
  if (!needs) return [];
  const a = agenticOf(profile);
  const out: string[] = [];
  if (needs.toolCalling && TOOL_RANK[a.toolCalling] < TOOL_RANK[needs.toolCalling]) out.push(needs.toolCalling === 'native' ? 'native tool calling' : 'tool calling');
  if (needs.structured && STRUCT_RANK[a.structured] < STRUCT_RANK[needs.structured]) out.push(needs.structured === 'json_schema' ? 'JSON schema answers' : 'JSON answers');
  if (needs.reasoning && a.reasoningControl === 'none') out.push('thinking on request');
  if (needs.signedReasoning && a.reasoningReplay !== 'signed') out.push('signed reasoning replay');
  if (needs.parallelToolCalls && !a.parallelToolCalls) out.push('several tool calls per step');
  if (needs.forcedToolChoice && !a.forcedToolChoice) out.push('a forced tool choice');
  if (needs.minToolBudget !== undefined && a.toolBudget < needs.minToolBudget) out.push(`${needs.minToolBudget} tools at once`);
  if (needs.minAgentGrade !== undefined && (a.agentGrade === undefined || a.agentGrade < needs.minAgentGrade)) out.push(`an agent grade of ${needs.minAgentGrade}`);
  for (const t of needs.serverTools ?? []) if (!(a.serverTools ?? []).includes(t)) out.push(`the provider's ${t.replace(/_/g, ' ')} tool`);
  return out;
}

/** True when the profile meets every agent need. */
export function meetsAgenticNeeds(profile: Pick<ModelCapabilityProfile, 'agentic'> | undefined, needs: AgenticNeeds | undefined): boolean {
  return agenticShortfall(profile, needs).length === 0;
}

/** Two sets of needs combined: the stricter of each. */
export function mergeAgenticNeeds(a: AgenticNeeds | undefined, b: AgenticNeeds | undefined): AgenticNeeds | undefined {
  if (!a) return b;
  if (!b) return a;
  const maxBy = <K extends string>(rank: Record<K, number>, x?: K, y?: K): K | undefined => (x === undefined ? y : y === undefined ? x : rank[x] >= rank[y] ? x : y);
  const max = (x?: number, y?: number): number | undefined => (x === undefined ? y : y === undefined ? x : Math.max(x, y));
  const toolCalling = maxBy(TOOL_RANK, a.toolCalling, b.toolCalling) as AgenticNeeds['toolCalling'];
  const structured = maxBy(STRUCT_RANK, a.structured, b.structured) as AgenticNeeds['structured'];
  const minToolBudget = max(a.minToolBudget, b.minToolBudget);
  const minAgentGrade = max(a.minAgentGrade, b.minAgentGrade);
  const serverTools = [...new Set([...(a.serverTools ?? []), ...(b.serverTools ?? [])])];
  return {
    ...(toolCalling ? { toolCalling } : {}),
    ...(structured ? { structured } : {}),
    ...(a.reasoning || b.reasoning ? { reasoning: true } : {}),
    ...(a.signedReasoning || b.signedReasoning ? { signedReasoning: true } : {}),
    ...(a.parallelToolCalls || b.parallelToolCalls ? { parallelToolCalls: true } : {}),
    ...(a.forcedToolChoice || b.forcedToolChoice ? { forcedToolChoice: true } : {}),
    ...(minToolBudget !== undefined ? { minToolBudget } : {}),
    ...(minAgentGrade !== undefined ? { minAgentGrade } : {}),
    ...(serverTools.length > 0 ? { serverTools } : {}),
  };
}
