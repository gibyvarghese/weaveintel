---
'@weaveintel/tools': minor
---

`@weaveintel/tools/actions`: governed actions as tools, from one catalogue.

- `actionTool(entry, { dispatch })` / `actionTools(entries, { dispatch, rows, select })`: an action catalogue entry
  (a descriptor with its JSON Schema, joined with its overlay: risk tier, approval policy, model hint) becomes a model
  tool. Each call goes to the host's `dispatch` with the caller's own context, the action and version fixed per tool;
  a context with no caller is refused before dispatch; refusals come back as tool errors.
- Tool names are provider-safe (`actionToolName`, `isProviderSafeToolName`): `sw.records.update` becomes
  `sw_records_update`, at most 64 characters, accepted by Anthropic, OpenAI and Gemini.
- Catalogue rows of the new tool kind `action` (`ACTION_TOOL_KIND`, `ActionToolRow`) rename, describe, pin a version
  range, switch off, keep off the MCP door or add scopes, as data.
- `buildActionManifest(entries, { dispatch, scopes, neverExpose })`: one MCP tool per action with the OAuth scopes
  its risk tier needs (row scopes are added, never instead), annotations from the tier, `endpointTools` for
  `weaveMcpEndpoint`, and `visibleTo(scopes)` with the manifest hash of what a token is shown.
