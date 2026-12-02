# @weaveintel/skills

## 0.4.0

### Minor Changes

- 6d370bd: New subpath `@weaveintel/skills/definitions`: agents and skills as tenant-scoped, versioned definitions. A register to create, save drafts (whole spec or JSON merge patch), check, submit, publish, roll back, pause, retire and remove them, with approvals as configuration (default none; removing for good needs two people; nobody approves their own version). Prompt bindings to `@weaveintel/prompts` (pinned or following the live version), `toSkillDefinition` and `planAgent` (published rows into what runs, with provenance), assistant model tools that draft but never publish, and a store port with an in-memory store, row codecs, column descriptions and a conformance contract for a host's own tables.

## 0.3.0

### Minor Changes

- 6820dc8: `chooseSkill` on any model: `skillSelectorFromModel(model, { profile })` and `skillSelectRequest` build the selector call with the structured fallback (JSON schema, JSON mode or a prompted block) and one repair; `parseSkillSelectAnswer` reads JSON out of loose text; with `profile`, an answer that still cannot be read becomes a clarify between the code-ranked top two (never a guess).
- 5aeb5c6: Choosing a skill for a chat message, as a library engine.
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

### Patch Changes

- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [d20ceb5]
  - @weaveintel/core@0.4.0
  - @weaveintel/encryption@0.1.4
  - @weaveintel/retrieval@0.2.3

## 0.2.2

### Patch Changes

- Updated dependencies
  - @weaveintel/core@0.3.0
  - @weaveintel/encryption@0.1.3
  - @weaveintel/retrieval@0.2.2

## 0.2.1

### Patch Changes

- Updated dependencies [766246e]
  - @weaveintel/core@0.2.0
  - @weaveintel/encryption@0.1.2
  - @weaveintel/retrieval@0.2.1

## 0.2.0

### Added

- **Tenant- and team-scoped overlays** (`scoped-overlays.ts`): `ScopedSkillOverlay` (a `SkillExtensionOverlay`
  with `tenantId` / `teamId`), `resolveScopedSkill(skill, overlays, scope)` applying vendor → tenant → team
  for the call's own tenant and team only, `withScopedOverlay` and `tightenSkillPolicy`. Tightening is strict:
  `allowedTools` is intersected (an overlay can never grant a tool the vendor skill lacked), the budget only
  shortens, approval only switches on, side effects only switch off, and an org or team can switch a skill
  off for itself but never back on past a vendor "off".
- **The skill store port**: `SkillStore` and `InMemorySkillStore` (vendor definitions, scoped overlays, eval
  records with `latestEval` at the most specific scope).
- `SkillDefinition.modelTier`, `contextRecipeId`, `evalSuiteId`.
- `activateSkills` options `scopedOverlays`, `scope` and `evaluationOf`.

### Changed

- `activateSkills` no longer offers a skill in `draft` lifecycle, nor one whose latest evaluation failed
  (`isSkillActivatable`).
