# How the extensions work

How the extensions handle tool output, show usage, and connect Pi to Claude Code. For setup and everyday use, start with the [extension list](../README.md#extensions).

## gh-readonly

- The wrapper supplies `--method GET` after validating the endpoint and flags. This removes a redundant argument without relying on `gh` to pick the HTTP method. The slash exception in query values applies only to relative file paths on the commit history endpoint, so refs and other query parameters keep their existing limits.
- Output is redacted before it is clipped to the display limits. Clipping first could cut a token in half at the boundary and leave a fragment the redaction patterns no longer match.
- Once a stop (timeout, cancellation, capture overflow) has begun, the child's `error` event is ignored. A failed kill must not settle the call early and clear the SIGKILL and settle timers; those timers guarantee the call finishes even if the process or an inherited pipe never closes.

## git-readonly

- Internal Git calls (version check, filter discovery, ref resolution) share the bounded capture used for user output, but a capture overflow is an `output_limit` failure, never silently clipped text. A clipped filter list or commit ID would make the safety checks act on partial data.

## readonly-tool-ui renderer

`render.ts` is display only and depends on text produced elsewhere. Update it when any of these change:

- Truncation notices must start with `[Output truncated by <tool>.`; the renderer excludes that line from line counts and colors it as a warning.
- `(no output)` is the tools' placeholder for empty output and counts as zero lines. A final newline ends the last line rather than adding an empty one.
- Pi's own aborts carry no tool details and are recognized by Pi's message text: `Operation aborted` or `Aborted after N retry attempts`.
- Validation errors thrown before a tool runs reach the renderer without a `status`, so they show as a generic `error`.
- A failure header ending in ` failed (<code>).` is joined with the following line, which holds the useful stderr text.
- On a failed call, the diagnostic outranks the call summary. When both cannot fit, the summary shrinks to about a third of the free width.
- While a call is running and collapsed, the result row shows only progress, because the call row above it already shows the call.

## usage-footer

- Footer segments claim width in the order they are appended, and a segment that does not fit is skipped, so append order is priority order: context, actionable status, cost, then idle automation hints and counts. Automation hints are hidden whenever an actionable status shows.
- `subagentCostEstimated` is true when any known child cost is a Claude Code estimate. `subagentCostComplete` is false when the subtotal leaves out children whose cost is unknown.
- `git symbolic-ref --quiet` exits 0 for attached and unborn branches. Only its documented exit status 1 means a detached HEAD. Any other failure leaves the branch unknown and uncached rather than guessing.
- The footer treats proactive compaction as enabled only in Pi child sessions, because the handoff implementation runs only there.
- On startup the footer clears the `usage-footer/run-timer` widget, which a previous instance of the extension may have left behind after a reload.
- Effort icons are Nerd Font private-use code points (bolt, empty circle, dotted circle, filled circle, flame). Terminals without a Nerd Font show placeholder boxes.

## interactive-subagents Claude Code plugin

The plugin under `pi-extension/subagents/plugin/` connects a Claude Code child to its Pi parent through sidecar files named in `PI_CLAUDE_*` environment variables:

| Script | Role |
| --- | --- |
| `hooks/on-stop.py` | Stop hook. Records the transcript path and writes the final response to the completion sentinel. |
| `hooks/on-user-prompt.py` | Clears the pending-question marker when the parent replies. |
| `mcp/ask_question.py` | Stdio MCP server for `ask_question`. Writes the question sidecar for the parent. |
| `statusline.py` | Writes Claude Code's running cost estimate for the Pi footer. |

- Completion: auto-exit children complete after any assistant turn, including turns after parent steering. Interactive children signal completion only for an autonomous first turn, when the transcript holds exactly one user message. A pending question suppresses completion.
- `ask_question` creates the pending marker (`O_EXCL`) before it atomically renames the question into place. Otherwise the Stop hook could see no pending marker and close the worker between the two writes.
- The Stop hook and status-line script must never disrupt the Claude Code child. The Stop hook catches every error and reports it on stderr so a missing completion signal can be diagnosed; the status-line script swallows all errors.

## safe_bash

`tools/safe-bash.ts` is not a standalone extension. The subagent launcher maps the `safe_bash` tool name to this file in `index.ts` and passes it to a child Pi process with `--extension` when a profile's `tools` lists `safe_bash`. It is a pattern denylist on the command text, not a sandbox.
