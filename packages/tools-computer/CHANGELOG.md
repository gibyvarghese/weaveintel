# @weaveintel/tools-computer

## 0.1.2

### Patch Changes

- Updated dependencies [d0c607b]
  - @weaveintel/tools@0.4.0
  - @weaveintel/provider-anthropic@0.2.1

## 0.1.1

### Patch Changes

- Updated dependencies [5d3d3ce]
- Updated dependencies [adc6816]
- Updated dependencies [634d6ab]
- Updated dependencies [6820dc8]
- Updated dependencies [65997db]
- Updated dependencies [adc6816]
- Updated dependencies [d20ceb5]
- Updated dependencies [9345001]
- Updated dependencies [5cbd10d]
  - @weaveintel/provider-anthropic@0.2.0
  - @weaveintel/core@0.4.0
  - @weaveintel/tools@0.3.0

## 0.1.0

### Added

- **Computer-use tools for any `weaveAgent`**, moved out of `@weaveintel/live-agents-runtime`: `createCuaToolRegistry`,
  `createComputerUseTools`, `wrapModelForCua` (with a `tools` option to send only some native definitions).
- **Safety hooks** from `@weaveintel/tools/ui-safety`: `allowedHosts` (with `currentUrl`), effects per call
  (`computerActionEffect`, `effectOf`), `confirmStep`, `describeStep`, `credentialRef` with `resolveCredential` and
  `focusedField`, and untrusted screenshots.
- **Availability probe** `isComputerUseAvailable` / `probeComputerUse`.
