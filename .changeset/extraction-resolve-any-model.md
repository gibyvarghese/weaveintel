---
'@weaveintel/extraction': minor
---

`resolveValueTool({ profile })`: for a model with prompted tools or no JSON schema, loose arguments are read (`readResolveArgs`: arguments as a JSON string, a kind in another case or spelling, `normalized`, `text` for words); an unreadable kind is still refused, with a hint to call again or ask the person. `looseArgumentsFrom(profile)` says when.
