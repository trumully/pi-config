# Test notes

How to run the suites is in the [package README](../README.md#tests). This file records why the fixtures are built the way they are.

## Isolating config and environment

`index.ts` reads the subagent config when it is imported, so a suite that loads it must import `isolated-agent-dir.ts` first. Otherwise the user's real `<agent-dir>/subagents.json` (for example `icons: "nerd"`) changes test expectations. The module points `PI_CODING_AGENT_DIR` at a temporary directory holding the bundled defaults. Because user config takes precedence as a whole file, that also keeps a package-local `config.json` out. It drops any config path inherited from a parent Pi session for the same reason.

Suites also clear inherited subagent and terminal variables (`PI_SUBAGENT_*`, `PI_CLAUDE_*`, and in `test.ts` also `HC_*` and `HERDR_*`). A run inside a real subagent would otherwise share its parent's capacity and tool allowlist.

## Fake `hc` in `test.ts`

`useFakeHc` routes herdr-app calls to an in-memory `hc`. `run` reports a live terminal but starts nothing; `get` and `ls` answer from the `terminals` map. The child's environment is read back from the fake launch's private descriptor directory, which the helper removes on cleanup.

The activity recorder test holds the activity file open from another process. On Windows, replacing a file that another process has open fails with `EPERM`, and the parent polls this file every second, so a burst of child events can collide with a read. The recorder must retry and still record the final `done`.

## Generated widget rows

`widget-tree.test.ts` builds each generated case from its own seed, so a failure names one case that replays alone:

```sh
WIDGET_SEED=<seed> WIDGET_CASE=<index> node --test extensions/interactive-subagents/test/widget-tree.test.ts
```

`WIDGET_CASES` sets how many cases run. The generator is mulberry32 because it is small and gives the same sequence on every platform.

The input alphabets are chosen so output checks can attribute characters:

- Generated text has no `.`, `…`, `[`, `]` or `$`. A `...` or `$` in a row came from the widget's cut marker or cost, and a bracketed state label must never appear.
- `\x1b[0m` is left out of the control sequences. The widget's own width guard emits it, so finding it says nothing about input leaking through.
- Bidi format controls go only into the tree prefix and the icon, which drop them.
- With a styling theme, every escape in a row must come from the theme, so the text passed to the theme must contain none.

## Live integration tests

`integration/herdr-surface.test.ts` covers legacy Herdr only. It skips when `HC_TERMINAL_ID` is set, because herdr-app has its own checks in `integration/herdr-core.test.ts`. Closing a tracked tab also closes its pane, so cleanup does not close those panes separately. `PI_TEST_TIMEOUT` overrides the per-test timeout in milliseconds (default 120000).

`integration/herdr-core.test.ts` launches a real `hc` terminal without calling a model:

- herdr-core resolves Pi's CLI from the running entry point's package, so the test points `process.argv[1]` at a throwaway `@earendil-works/pi-coding-agent` package whose `cli.mjs` imports `fake-pi-cli.mjs`.
- `fake-pi-cli.mjs` reads no credentials. It records the task, waits for one steering line, answers with both, marks its activity done through the production recorder, and exits. It writes OSC 7501 `state=idle` so `hc` reports the terminal idle, which is the state `hc wait` observes.
- The parent API stand-in persists and acknowledges delivered messages the way Pi's transcript does. After the first result arrives, the test waits one more watcher poll interval so a duplicate delivery would show up.
- `hc` wraps sent text in an `<hc from="...">` envelope, so the result assertion allows text around the steering marker.
