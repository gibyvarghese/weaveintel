---
"@weaveintel/agents": minor
---

An agent run that called tools and then replied with no text is asked once more for its answer, in a new user message, instead of returning `output: ''`. New options `emptyReplyRetries` (default 1; 0 keeps the empty reply) and `emptyReplyPrompt`, plus the exported `DEFAULT_EMPTY_REPLY_PROMPT`. The empty turn is not kept, and the request is only made while a step remains. The supervisor's `think` tool now says its notes are private and no longer echoes the thought back: with the echo, Claude Haiku 4.5 wrote its whole answer into `think` and then ended its turn empty.
