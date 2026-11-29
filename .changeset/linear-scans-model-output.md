---
"@weaveintel/core": patch
"@weaveintel/agents": patch
---

Reading a model's text no longer risks polynomial time on hostile output. `splitThinkTags` and the fenced-block reads
in `jsonFromText` and `readPromptedReply` scan linearly instead of using lazy regexes. Results are unchanged. New
`fencedBlocks(text, lang?, limit?)` in core returns the bodies of fenced blocks.
