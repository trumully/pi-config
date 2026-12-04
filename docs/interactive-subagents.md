# How interactive subagents work

How a subagent gets its configuration, runs in Herdr, and delivers a result. For setup, commands, and profiles, see the [interactive subagents guide](../extensions/interactive-subagents/README.md).

## Config

- `config.ts`: a parent pins the exact config file it chose in `SUBAGENT_CONFIG_FILE_ENV`, and children inherit it. A project-local `PI_CODING_AGENT_DIR` therefore cannot swap in different settings.
- If a pin is set, it is the only candidate. A missing or broken pinned file is an error; there is no fallback. Without a pin, the order is `<agent-dir>/subagents.json`, then the legacy package-local `config.json`, then the bundled `config.json.example`. An explicit `agentDir` argument ignores the pin.
- The first file found is the whole config. Later candidates are never merged in.
- Candidates are resolved on each call, so environment changes apply.
- `index.ts` resolves the config file before writing any session, loadout, or activity file, so a broken config leaves nothing behind. Child settings follow the root session, not a project-local or saved agent directory.

## Sandbox and loadout

- Restriction is default-deny: `--no-extensions`, a `--tools` allowlist, and one `-e` per extension that backs an allowed tool. A `null` allowlist means the spawn is deliberately unrestricted (for example, a fork clone).
- The `subagent_agents` frontmatter field grants the spawning tools, not the `tools` list. The child enforces it through `PI_SUBAGENT_ALLOWED`.
- The allowlist includes the child controls (`ask_question`, `self_compact`). For profiles that grant `codemode`, the launcher loads `tools/codemode.ts` with the same `--tools` selection as direct calls. It uses Pi's Codemode factory with `models: false` so scripts cannot make separate model calls outside the tool grants. Restricted launches do not load the built-in MCP extension. The tool grants are not an OS sandbox.
- Restricted children have extension discovery turned off, and role-local agent directories do not inherit global extensions. The Herdr reporter and the footer are therefore loaded explicitly.
- Every depth uses a strict whitelist: a restricted child may spawn only its pinned agents, and a top-level session may spawn only what `subagents_list` shows. The one exception is a top-level `fork: true` clone, which has no role and inherits the caller's toolset. Without this check, a missing or unknown `agent` would launch an unrestricted child. An agent may not spawn itself.
- At spawn time, the fully resolved sandbox is written to `<sessionFile>.loadout.json`. Resume replays that snapshot instead of re-reading the agent file, so edits to the profile do not change a resumed run. If the snapshot is missing, resume refuses rather than relaunching unrestricted.
- Launch and resume build argv through one shared helper so the two cannot drift. Environment variables and `cwd` stay with the caller because they differ slightly between the two.
- Other extensions can register a tool's backing file at runtime. The registration hook is published on a process-global because jiti loads project-local extensions as separate module instances. A registered path is used when the built-in path no longer exists on disk.

## Names and registry

- Each spawner session keeps a name registry in its own artifact directory (`artifacts/<sessionId>/subagent-registry.json`). Resume can find it from the session ID alone, without scanning the sessions tree.
- The registry entry is written at launch, not at completion, so the name still resolves if the parent dies mid-run.
- Names are reserved synchronously, before any `await`. Parallel `subagent` calls run their synchronous prefix before any launch registers, so without this they would all claim the same name. Default names stay unique across finished runs as well as running ones.
- Registry writes happen under a lock and use a temp file plus rename. A claim replaces only the run that was inspected before ownership was acquired.
- A name that matches a running child always steers it. A running session is never resumed: two processes appending to one `.jsonl` corrupt it.

## Process ownership and capacity

- `lifecycle.ts`: only `ESRCH` proves that a process is gone. Permission and other errors count as unknown, which is treated as alive.
- Acquiring ownership never removes existing ownership. Stale recovery requires a dead PID plus Herdr confirming that the child is absent. An incomplete launch is never recovered, because a delayed Herdr start may still appear.
- `capacity.ts`: the root session writes the shared limit, and nested children inherit its scope. Existing runs count against the limit, including legacy or unknown records. They are imported before a new launch is admitted rather than left to race watcher recovery.
- A slot can be reclaimed only from a run proven to have ended or a reservation that was never submitted. Unknown liveness keeps the slot occupied. Herdr is consulted to reconcile stale slots only when capacity is full.
- The run link is persisted before Herdr is called. From then on a launch failure is uncertain and must be reconciled through `hc`, not treated as an unused reservation.

## Herdr

- `herdr.ts` keeps all Herdr CLI calls, JSON parsing, and terminal reads in one place.
- Top-level agents get a tab that does not take focus. A nested agent splits its parent's pane only when both resulting panes stay readable: right on wide screens, down on compact ones. Otherwise it gets its own tab, and so does a pane whose geometry is unknown.
- The terminal name is reserved before transcript ownership is claimed. After lookup, the immutable address is used, never a name that could be reused after exit.
- A child that disappears from Herdr counts as a clean exit only when a sidecar, a Claude stop sentinel, or a durable child signal (activity phase `done`) confirms it. Otherwise the outcome is `unconfirmed`. A transient Herdr error is never read as an exit, and there is a bounded wait for a late exit signal after the agent disappears.
- Interrupt-and-replace (`herdr-core.ts`) trusts only the status `hc` observes. The replacement is typed only if the child was idle to begin with, or if `hc` reports the stop key's outcome as `stopped` and the child as idle. Blocked, unreported, exited, or ambiguous states throw before anything is typed. A stopped turn does not mean processes the child started have stopped, and nothing is rolled back. Legacy Herdr has no interrupt command that reports its effect, and pressing keys blind could answer a dialog, so the feature works only with herdr-app.
- `hc` cannot send conditionally on `done` or `error`, so the send itself is guarded instead of relying on a status read taken before the typing delay.
- Launches use a private descriptor read by `herdr-core-launcher.mjs`, so prompts and environment values never need shell quoting and long prompts never reach a Windows command line. The launcher reuses Pi's running JS entry point to avoid package-root resolution through the extension loader. Claude is a native executable, so very large Claude tasks are kept below the Windows command-line limit.
- Follow-up messages to a live agent have their newlines flattened so each one arrives as a single turn. Resume prompts are typed into the pane, where Pi does not expand `@path`, so they are sent inline.

## Delivery mailbox

`delivery.ts` holds completion results and child questions durably for the parent.

- Every notification is written to disk before it goes to Pi, under a stable ID: `<parentSessionId>:<runId>:<kind>[:<suffix>]`.
- Pi's `sendMessage` returns before the message is persisted, so sending is never an acknowledgement. An item is acknowledged only when a persisted `custom_message` entry carrying its `deliveryId` appears in the parent session.
- Pi emits `message_end` just before it appends the entry, so the check runs on the next macrotask.
- Delivery is at-least-once with duplicate suppression, not exactly-once. The transcript append and the mailbox removal are separate writes, and recovery relies on the stable ID.
- In-memory states: no entry means pending, `IN_FLIGHT` means handed to Pi, and `ACKNOWLEDGED` means a persisted entry was seen. An acknowledged item is never resent, even if deleting its file failed. Within one runtime, an in-flight item is resent only after `RETRY_AFTER_MS` with no persisted entry, so a message still queued inside Pi is not sent twice.
- Pending items are replayed on session start, on reload, and when the parent goes idle. That idle check needs no model call.
- `put` must be durable and idempotent. Recording throws on failure so callers can keep their source (for example, a `.ask` file). An unreadable item is set aside once instead of warning on every replay.
- A watcher belongs to the parent session that spawned it. If Pi switches sessions, the watcher leaves the durable running record alone, and reopening that parent delivers the result. The mailbox is bound before reconciliation so recovered results go to the correct session.

## Questions from children

- `ask_question` writes `${sessionFile}.ask` atomically, keeps the child session open in the `waiting` phase, and returns `terminate` so Pi skips the automatic model request. `terminate` is attached with `Object.assign` because older peer type definitions do not declare it.
- The parent deletes the `.ask` file only after the question is recorded in the mailbox. Until then it retries on each tick. The pending marker is left for the child's reply hook to clear.
- Question IDs come from the producer, with a content fingerprint as a fallback for older children.
- A `.ask` file that stays unparseable and unchanged for `MALFORMED_ASK_SETTLE_MS` is quarantined, and the parent is told once that the child may be waiting.

## Child exit (`subagent-done.ts`, `handoff-controller.ts`)

- `subagent-done.ts` does nothing if it is loaded into a session that is not a child.
- Children never end themselves through a tool. Auto-exit children shut down on `agent_settled`. `agent_end` is not final, because Pi may still retry or run queued work. Interactive children end when the person exits the pane.
- A turn that ends with `stopReason: "error"` (for example, retries exhausted on an overload) still exits so the parent wakes up. The error goes to the parent through the `.exit` sidecar, and the watcher can fall back to the session file. Otherwise the parent would see exit code 0 and an old assistant message, and report success.
- Manual input to an auto-exit child closes it once the latest turn completes normally. Escape or abort leaves it open.
- A child never shuts down while anything is outstanding: a pending question, a checkpoint handoff, a queued threshold request, or children of its own whose results have not arrived. `index.ts` publishes its live child count on a process-global symbol, and `subagent-done.ts` reads it, assuming zero if it is absent.
- Progress reporting is registered after the lifecycle handlers so the activity snapshot exists before the first publication.

## Proactive compaction and handoff

- The threshold latches once reached and rearms only after usage falls below it by the hysteresis margin.
- State is persisted before any asynchronous compaction or continuation is scheduled. The handoff is saved synchronously before Pi is asked to end the run. If that save fails, the tool call fails.
- Steering happens at `turn_end`, after the assistant's whole tool batch. It requests a checkpoint before the next model request without interrupting a running tool or changing Pi's native automatic compaction.
- The manual compact API aborts active work if called at the wrong time, so it runs only from `agent_settled`, when the context is idle.
- A user or parent message accepted while compaction runs serves as the continuation itself.
- A crash between the phase write and the resume prompt is recovered from the next explicit input. If the sidecar cannot be trusted, the child never exits silently with a possibly unfinished task.
- Checkpoint text is never reported as a task result. A child that exits during `self_compact` reports only the handoff status and how to recover.

## Resume

- A resume always runs autonomously and delivers its result later. An interactive resume would park the pane waiting for a person.
- A resume records the existing entry count by counting newlines, not parsing JSON, so a large transcript does not block the UI.
- A Claude resume uses the saved Claude session and launch settings. It never falls back to a fresh session or to the profile's current settings.
- A Claude stop sentinel confirms a finished turn, not process exit, so an orphaned process is ruled out before another process opens the same transcript. A delayed launch is never reported as exited or resumed.

## Usage and cost

- Unknown cost is never treated as zero, and a run with no readable usage is never shown as free.
- Claude Code reports list-price estimates, not billed charges. An explicit unknown-model signal is authoritative, so an older status-line snapshot never turns an unknown final cost into a known number. Final totals win, and otherwise the latest live cost is kept.
- The Claude usage sidecar never copies transcript text.
- A forked child's transcript contains entries copied from its parent. They are excluded so the parent's work is not billed twice. A legacy fork needs its parent to identify those entries, and without the parent the child's cost is not recorded at all, rather than recording the parent's bill.
- Entries that predate a run are skipped by offset. Without the run's metadata the offset is unknown, and counting from zero would bill earlier runs to this one.
- Pi usage covers only the current launch or resume. After a resume, Claude's sidecar cost may include earlier spend in the same Claude session.
- Tool results, compactions, and branch summaries without usage count as free, because Pi records usage on them only when they cost something. An assistant turn without usage makes the total incomplete.
- A retained usage record proves only the usage captured so far. A partial write leaves the previous record intact. Usage is retained before the pane closes, and Claude is closed first so its final `cost-state` can reach the transcript.
- Partial trailing JSONL lines are ignored because transcripts may still be flushing.
- Session headers are read from the first line only, because session files grow to many megabytes.

## Activity and status

- A separate heartbeat keeps passive counts fresh without advancing `updatedAt`, `sequence`, `latestEvent`, or `phase`. A healthy reporter does not mean the agent is making progress.
- A bad optional summary does not discard otherwise valid lifecycle state.
- On Windows a file open in another process cannot be replaced (`EPERM`, `EACCES`, `EBUSY`). The parent polls the activity file every second, so bursts of writes can collide with it. Renames retry those errors with short backoff (`RENAME_RETRY_DELAYS_MS`). Without the retries a burst could use up `MAX_WRITE_FAILURES` and turn the recorder off before it writes `done`.
- A watching spawner clears `running` when the process exits, so its flag outranks an activity file, which can lag shutdown. Without a watching spawner, a child whose own activity says `done` has finished. A row kept visible only by a stale flag does not vouch for its children's flags.
- A child is interactive when its profile sets `interactive: true`, or, if the field is absent, when it does not auto-exit. Interactive children do not wake the parent on stalled or recovered transitions, because the person is working in that pane. The widget still updates.
- Old display-mode values are still accepted and ignored so existing configs keep loading.
- A Pi row shows `needs reply` while the child's activity is `waiting` and its last tool, or last event, is `ask_question`. The tool returns before the turn ends, so later events replace `latestEvent` but not `toolName`. A new agent run clears `toolName`, because the reply starts one.
- `no status update` (kind `stalled`) means the activity record has been missing, unreadable, or unchanged for `SNAPSHOT_STALLED_AFTER_MS`. It says nothing about whether the child is hung.
- Claude Code rows use only what the exit watcher already fetches. `getRunningSurface` passes on `hc`'s `status.state` (`working`, `idle`, `blocked`) when the terminal reports one, and `pollForExit` hands it to `onTick`. No status, an unknown state, legacy Herdr, or a failed lookup becomes `unavailable` for that tick, so a stale `working` or `blocked` never lingers. None of these count as an exit; that still takes an exit sidecar, a stop sentinel, or Herdr reporting the agent gone.
- A Claude row shows `needs reply` only while `${sentinelFile}.pending` holds a UUID. The MCP `ask_question` bridge writes it and the `UserPromptSubmit` hook removes it when the reply arrives. The watcher only reads it. `blocked on a dialog` outranks `needs reply`, because a permission dialog must be cleared first. Herdr's own pane is the way to see more; the widget adds no viewer.

## Widget

- Render never touches the filesystem. A one-second timer refreshes cached rows, transcripts are re-parsed at most every five seconds, and the spinner timer only requests a redraw.
- Text from agents is sanitized before styling: no escape sequences, control characters, or line breaks. A profile icon is drawn only if it is one safe glyph, no wider than two columns, that the icon set can draw (Nerd Font private-use glyphs need `nerd`, and `ascii` draws only printable ASCII).
- The Nerd Font status glyphs (circle slices, pause-circle, close-circle) follow pi-subagent-manager (MIT); see `THIRD-PARTY-NOTICES.md`.
- A finished ancestor is shown only when a live descendant sits below it.
- A row's label is the activity, or the state's default label when there is none. Active and running rows have no default label, because the spinner already says so; a finished row has none either.
- Space is allocated in this order: a short name and up to 24 columns of label first, then tree connector, glyph, indentation, and the full badge. Elapsed time, tokens, and cost come next, and a longer label fills what remains. Metrics are dropped before the name or label. On the narrowest panes the label is cut before the name drops below six columns. The decorative profile icon never takes columns from the name or a metric.
- One blank line below a non-empty widget keeps it clear of Pi's input separator.

## Reload and multiple sessions

- `/reload` re-imports the module, but closures from the old module keep running. Timers and poll loops are stored on process-global symbols so the new load can clear them ([HazAT/pi-interactive-subagents#5](https://github.com/HazAT/pi-interactive-subagents/issues/5)).
- Pi can run several sessions in one process. Each session start installs a fresh poll-abort controller, because a previous session's shutdown aborts the shared one.
- Aborting a watcher stops only observation. Herdr owns the child process, so its record stays `running` and the abort is never reported as a confirmed exit.

## Tool text

- Pi shows prompt snippets and guidelines only in its default system prompt, so each tool description repeats every rule. Pi removes duplicate guideline bullets, so tools can share them.
- A completion result stays in full in model context and wakes the orchestrator with a steer. The renderer shows it collapsed to a lifecycle label until expanded.
