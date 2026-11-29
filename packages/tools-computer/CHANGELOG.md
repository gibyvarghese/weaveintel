# @weaveintel/tools-computer

## 0.1.0

### Added

- **Computer-use tools for any `weaveAgent`**, moved out of `@weaveintel/live-agents-runtime`: `createCuaToolRegistry`,
  `createComputerUseTools`, `wrapModelForCua` (with a `tools` option to send only some native definitions).
- **Safety hooks** from `@weaveintel/tools/ui-safety`: `allowedHosts` (with `currentUrl`), effects per call
  (`computerActionEffect`, `effectOf`), `confirmStep`, `describeStep`, `credentialRef` with `resolveCredential` and
  `focusedField`, and untrusted screenshots.
- **Availability probe** `isComputerUseAvailable` / `probeComputerUse`.
