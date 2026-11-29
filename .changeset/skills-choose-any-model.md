---
'@weaveintel/skills': minor
---

`chooseSkill` on any model: `skillSelectorFromModel(model, { profile })` and `skillSelectRequest` build the selector call with the structured fallback (JSON schema, JSON mode or a prompted block) and one repair; `parseSkillSelectAnswer` reads JSON out of loose text; with `profile`, an answer that still cannot be read becomes a clarify between the code-ranked top two (never a guess).
