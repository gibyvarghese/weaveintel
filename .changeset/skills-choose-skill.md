---
'@weaveintel/skills': minor
---

Choosing a skill for a chat message, as a library engine.

- New `chooseSkill`: short-answer stay on an open run (no model call), shortlist (lexical, or hybrid with an
  embedder), one injected structured model call, then checks in code — an invented skill id is `none`, a clarify needs
  two offered options, a low-confidence pick of a side-effecting skill becomes a clarify, `button`-only skills are
  never chosen for chat, and a model failure falls back to the lexical top only when it clearly matched and has no side
  effects. Returns `skill | clarify | stay | none` plus a trace. Exports `SKILL_SELECT_PROMPT`, `SKILL_SELECT_SCHEMA`
  and `skillSelectData` (message fenced as data), `overlapProblems` (catalog quality gate) and `runSkillChoosingCases`.
- New `skillChoiceConfidence`: high / medium / low from score gaps and the selector's agreement with the retriever,
  never from the model. Hybrid candidates now carry `lexicalScore` / `embeddingScore` so gaps are measured on a
  comparable scale (RRF scores are rank-based).
- `createSkillRouter`: the selector may return `outcome: 'clarify'` (`clarifySkillIds`, `clarifyQuestion`) or
  `outcome: 'stay'` (`stayRunId`, from `route(query, skills, { openRuns })`); results carry `outcome` and
  `confidence`. Existing selectors work unchanged.
- `SkillDefinition` gains optional `counterExamples` and `entry` (`'chat' | 'button' | 'both'`); overlays gain
  `counterExamplesAppend`.
- Scoring fixes: `examples[].input` now counts (and is on the embedding card); `counterExamples` and `whenNotToUse`
  only lower a skill (0.2.x counted `whenNotToUse` words as matches); a skill with no lexical overlap scores 0 —
  `priority` no longer lifts an unrelated skill — and the lexical retriever never returns zero-score skills.
