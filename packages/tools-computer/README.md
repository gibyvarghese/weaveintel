# @weaveintel/tools-computer

**Computer-use tools (screenshot, click, type, shell, file editor) for any `weaveAgent`.**

## Why it exists

Some work can only be done by looking at a screen and acting on it. These are the tools for that: the three
Anthropic computer-use tools (`computer`, `bash`, `str_replace_editor`) as an ordinary `ToolRegistry`, and a model
wrapper that sends their native definitions. They used to live inside `@weaveintel/live-agents-runtime`; they live here
so a plain `weaveAgent` (a skill's agent, say) can use them without the live-agents mesh. `live-agents-runtime`
re-exports them, so its imports keep working.

It is a **separate, install-it-yourself package**, like `@weaveintel/tools-browser`: driving a screen needs a display
or a VM driver, and agents that never do that should not carry it.

## When to reach for it

When an agent must work a desktop or a sandboxed VM, after APIs and the browser tools are ruled out. Check
`isComputerUseAvailable()` before offering the tools: it is true only when something takes screenshots and something
performs actions (injected functions, or Linux with `DISPLAY`, `scrot` and `xdotool`).

## How to use it

```ts
import { weaveAgent } from '@weaveintel/agents';
import { createCuaToolRegistry, wrapModelForCua, isComputerUseAvailable } from '@weaveintel/tools-computer';

const env = { screenshot: vm.screenshot, performAction: vm.act, currentUrl: vm.url, focusedField: vm.focused };
if (isComputerUseAvailable(env)) {
  const agent = weaveAgent({
    model: wrapModelForCua(model, { tools: ['computer'] }),
    tools: createCuaToolRegistry({
      ...env,
      tools: ['computer'],
      allowedHosts: ['app.example.com'],          // with currentUrl
      confirmStep: (step) => askThePerson(step),  // only for steps that are not read-only
      resolveCredential: ({ ref }) => vault.get(ref),
    }),
    visionLoop: true,
  });
}
```

## Safety hooks (shared with `@weaveintel/tools-browser`, from `@weaveintel/tools/ui-safety`)

| Hook | What it does |
| --- | --- |
| `allowedHosts` + `currentUrl` | No action while the screen shows a page off the list; an action that moves it off is refused. Building with `allowedHosts` but no `currentUrl` throws. |
| Effects | `schema.riskLevel` is the most a tool can do (`computer`: `external-side-effect`, `bash`: `privileged`, `str_replace_editor`: `write`). `effectOf(input)` gives one call's effect: screenshot/mouse_move/scroll are `read-only`, type is `write`, clicks and keys are `external-side-effect`; editor `view` is `read-only`. |
| `confirmStep(step)` | Called before every call that is not read-only; a `false` holds it (`refused: 'held'`, nothing done). |
| `describeStep(ctx, input)` | The pending step for a confirm card: action, target (coordinates, key, file), text, page URL, a summary sentence. |
| `credentialRef` + `resolveCredential` | The model names a stored credential; the host types the secret. With `focusedField`, model text into a password field is refused; secret-shaped text is refused always. |
| Untrusted output | Screenshots carry `untrusted: { source: 'screen', url, note }` and `metadata.untrusted`; shell and file output carry `metadata.untrusted`. |

## What's in the box

| Export | What it does |
| --- | --- |
| `createCuaToolRegistry(opts)` | The tools as a `ToolRegistry` (all three by default; `tools` picks) |
| `createComputerUseTools(opts)` | The same tools as `UiTool[]` |
| `wrapModelForCua(model, opts)` | Adds the native computer-use tool definitions to every request |
| `computerActionEffect(action)` | The effect of one `computer` action |
| `isComputerUseAvailable(opts)`, `probeComputerUse(opts)` | Whether (and why not) computer use can run here |

## License

MIT.
