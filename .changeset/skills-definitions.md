---
'@weaveintel/skills': minor
---

New subpath `@weaveintel/skills/definitions`: agents and skills as tenant-scoped, versioned definitions. A register to create, save drafts (whole spec or JSON merge patch), check, submit, publish, roll back, pause, retire and remove them, with approvals as configuration (default none; removing for good needs two people; nobody approves their own version). Prompt bindings to `@weaveintel/prompts` (pinned or following the live version), `toSkillDefinition` and `planAgent` (published rows into what runs, with provenance), assistant model tools that draft but never publish, and a store port with an in-memory store, row codecs, column descriptions and a conformance contract for a host's own tables.
