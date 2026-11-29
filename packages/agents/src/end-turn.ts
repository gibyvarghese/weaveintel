/**
 * @weaveintel/agents — Ending a turn from inside a tool
 *
 * Some tools do not finish the agent's work: they hand it to a person. A question the model asks
 * (`ask_person`), a write that waits for the person's confirmation, a hand-over to another skill.
 * Such a tool throws an `EndTurnSignal`. The agent loop then:
 *   1. records `toolResult` as that call's tool result (so every tool call keeps its answer, and the
 *      conversation can be continued later without a dangling call),
 *   2. finishes the other calls of the same batch normally,
 *   3. stops and returns `status: 'needs_approval'` with `metadata.endTurn` describing which call ended
 *      the turn and its `payload`.
 *
 * This is the interruption shape of OpenAI's Agents SDK and LangGraph's `interrupt()`, without holding a
 * process open: the caller stores the conversation (`AgentResult.messages`) and starts a new run when
 * the person answers.
 */

/** Thrown by a tool's `invoke()` to end the agent's turn and wait for a person. Not an error. */
export class EndTurnSignal<P = unknown> extends Error {
  constructor(
    /** What the model reads as this call's tool result (never phrased as success when nothing ran). */
    readonly toolResult: string,
    /** Whatever the caller needs to resume: a question, a pending call, a hand-over. */
    readonly payload: P,
  ) {
    super('__WEAVE_END_TURN__');
    this.name = 'EndTurnSignal';
  }
}

/** `AgentResult.metadata.endTurn` when a tool ended the turn. */
export interface EndTurnInfo<P = unknown> {
  readonly toolName: string;
  readonly toolCallId: string;
  readonly payload: P;
}

/** True when an agent result stopped because a tool ended the turn. */
export function endTurnOf<P = unknown>(result: { readonly metadata?: Record<string, unknown> }): EndTurnInfo<P> | undefined {
  const v = result.metadata?.['endTurn'];
  return v !== null && typeof v === 'object' ? (v as EndTurnInfo<P>) : undefined;
}

/** Collects the first end-turn signal of a tool batch (internal to the agent loop). */
export interface EndTurnSink {
  first?: EndTurnInfo;
}
