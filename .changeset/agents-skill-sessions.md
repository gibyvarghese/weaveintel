---
'@weaveintel/agents': minor
---

Skill sessions and interaction primitives, plus three agent-loop fixes.

- **Fix:** the per-tool HITL interrupt now honours `schema.requiresApproval` (what `defineTool`/`weaveTool` set); the
  old `requireApproval` spelling still works. Before, a per-tool approval never fired.
- **Fix:** tools registered mid-run (e.g. by a `find_tools` call) are offered to the model on the next step
  (definitions are re-read each step, rebuilt only when the registry changes), and with `handoffs` configured the
  registry is a live overlay instead of a copy, so such tools are callable too.
- `AgentResult.messages` now carries the run's conversation (it was always empty).
- New `weaveAgent` option `modelOptions` (metadata, maxTokens, …) sent on every model call — how thinking/reasoning
  options reach the provider.
- New `EndTurnSignal` / `endTurnOf`: a tool can end the turn (`status: 'needs_approval'`, `metadata.endTurn`).
- New interaction primitives: `createAskPersonTool` (typed answers, refuses secret-asking prompts), `answerToText`,
  `createHandoffTool`, `createPendingToolCall` (exact call + sha-256 digest + owner + expiry), `confirmDecision`,
  `runConfirmedToolCall` (runs once through an injected confirm wrapper), and never-success texts for decline,
  change, expiry and mismatch.
- New `weaveSkillSession` with a `SkillRunStore` port (compare-and-set) and `createInMemorySkillRunStore`: one turn
  per request, ending in answer, question, confirm, completed or failed; owner-checked, single-use resumes; thinking
  (adaptive or budget), planning, reflection and verification passed through.
