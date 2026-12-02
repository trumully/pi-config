import { EXAMPLE_CONFIG_PATH, LEGACY_CONFIG_PATH, readSubagentConfig, subagentConfigCandidates } from "./config.ts";

export const SNAPSHOT_STALLED_AFTER_MS = 60_000;
export const DEFAULT_STATUS_LINE_LIMIT = 4;
export const MAX_STATUS_NAME_LENGTH = 72;
export const MAX_STATUS_LINE_LENGTH = 120;

export type SubagentStatusKind = "starting" | "active" | "waiting" | "stalled" | "running";
export type SubagentStatusSource = "pi" | "claude";
export type SubagentStatusTransition = "stalled" | "recovered" | null;
export type StatusSnapshotState = "unseen" | "present" | "missing" | "invalid" | "wrong-id";
export type StatusActivityPhase = "starting" | "active" | "waiting" | "done";
export type ClaudeHerdrStatus = "working" | "idle" | "blocked" | "unavailable";

export interface StatusConfig {
  enabled: boolean;
  icons: StatusIconSet;
  profileIcons: boolean;
  lineLimit: number;
}

const LEGACY_STATUS_MODES = ["compact", "minimal", "full"];

export type StatusIconSet = "unicode" | "nerd" | "ascii";

export type StatusObservation =
  | {
      snapshot: "present";
      updatedAt: number;
      sequence: number;
      phase: StatusActivityPhase;
      activeScope?: string;
      activeSince?: number;
      waitingSince?: number;
      latestEvent?: string;
      activityLabel?: string;
      questionPending?: boolean;
    }
  | {
      snapshot: "missing" | "invalid" | "wrong-id";
      snapshotError?: string;
    };

export interface SubagentStatusState {
  source: SubagentStatusSource;
  startTimeMs: number;
  firstObservationAtMs: number | null;
  lastActivityAtMs: number | null;
  lastActivitySequence: number | null;
  localOverrideAtMs: number | null;
  localOverrideSequence: number | null;
  activeNow: boolean;
  activeSinceMs: number | null;
  activeScope: string | null;
  waitingSinceMs: number | null;
  phase: StatusActivityPhase | null;
  latestEvent: string | null;
  activityLabel: string | null;
  /** The child's own evidence that its question is still unanswered (Pi activity record or Claude .pending marker). */
  questionPending?: boolean;
  /** Claude only: status from the exit watcher's Herdr lookup; undefined until the first lookup. */
  herdrStatus?: ClaudeHerdrStatus;
  snapshotState: StatusSnapshotState;
  snapshotProblemSinceMs: number | null;
  snapshotError: string | null;
  currentKind: SubagentStatusKind;
}

export interface StatusSnapshot {
  kind: SubagentStatusKind;
  elapsedText: string;
  activeDurationText: string | null;
  activeScope: string | null;
  waitingDurationText: string | null;
  activityLabel: string | null;
  snapshotProblemText: string | null;
  statusLabel: string | null;
}

export interface CappedStatusLines {
  visibleLines: string[];
  overflow: number;
}

function invalidStatusConfig(source: string, message: string): never {
  throw new Error(`Invalid subagent status config in ${source}: ${message}`);
}

function requireObject(value: unknown, source: string, fieldName: string): Record<string, unknown> {
  if (value == null || typeof value !== "object" || Array.isArray(value)) {
    invalidStatusConfig(source, `${fieldName} must be an object`);
  }
  return value as Record<string, unknown>;
}

function requireBoolean(value: unknown, source: string, fieldName: string): boolean {
  if (typeof value !== "boolean") {
    invalidStatusConfig(source, `${fieldName} must be a boolean`);
  }
  return value;
}

function rejectUnsupportedKeys(
  value: Record<string, unknown>,
  allowedKeys: string[],
  source: string,
  fieldName: string,
): void {
  const unsupportedKeys = Object.keys(value).filter((key) => !allowedKeys.includes(key));
  if (unsupportedKeys.length > 0) {
    invalidStatusConfig(source, `${fieldName} has unsupported key(s): ${unsupportedKeys.join(", ")}`);
  }
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 1)}…`;
}

export function normalizeStatusName(name: string): string {
  const collapsed = name.replace(/\s+/g, " ").trim() || "subagent";
  return truncateText(collapsed, MAX_STATUS_NAME_LENGTH);
}

function boundStatusLine(line: string): string {
  return truncateText(line.replace(/\s+/g, " ").trim(), MAX_STATUS_LINE_LENGTH);
}

export function parseStatusConfig(rawConfig: unknown, source = "config.json"): StatusConfig {
  const config = requireObject(rawConfig, source, "root");
  const status = requireObject(config.status, source, "status");
  rejectUnsupportedKeys(status, ["enabled", "mode", "icons", "profileIcons"], source, "status");
  const enabled = requireBoolean(status.enabled, source, "status.enabled");
  if (status.mode !== undefined && !LEGACY_STATUS_MODES.includes(status.mode as string)) {
    invalidStatusConfig(
      source,
      'status.mode is deprecated and ignored; remove it (old values "compact", "minimal" and "full" are still accepted)',
    );
  }
  const icons = status.icons === undefined ? "unicode" : status.icons;
  if (icons !== "unicode" && icons !== "nerd" && icons !== "ascii") {
    invalidStatusConfig(source, 'status.icons must be "unicode", "nerd", or "ascii"');
  }
  const profileIcons = status.profileIcons === undefined
    ? true
    : requireBoolean(status.profileIcons, source, "status.profileIcons");

  return {
    enabled,
    icons,
    profileIcons,
    lineLimit: DEFAULT_STATUS_LINE_LIMIT,
  };
}

export function loadStatusConfig(configPath?: string, examplePath?: string): StatusConfig {
  const candidates = configPath === undefined && examplePath === undefined
    ? subagentConfigCandidates()
    : [configPath ?? LEGACY_CONFIG_PATH, examplePath ?? EXAMPLE_CONFIG_PATH];
  const { sourcePath, config } = readSubagentConfig(candidates);
  return parseStatusConfig(config, sourcePath);
}

export function formatElapsedDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;

  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) return `${hours}h ${minutes}m`;

  return `${minutes}m`;
}

export function createStatusState(params: {
  source: SubagentStatusSource;
  startTimeMs: number;
}): SubagentStatusState {
  const initialKind = params.source === "claude" ? "running" : "starting";
  return {
    source: params.source,
    startTimeMs: params.startTimeMs,
    firstObservationAtMs: null,
    lastActivityAtMs: null,
    lastActivitySequence: null,
    localOverrideAtMs: null,
    localOverrideSequence: null,
    activeNow: false,
    activeSinceMs: null,
    activeScope: null,
    waitingSinceMs: null,
    phase: null,
    latestEvent: null,
    activityLabel: null,
    snapshotState: "unseen",
    snapshotProblemSinceMs: null,
    snapshotError: null,
    currentKind: initialKind,
  };
}

type PresentObservation = Extract<StatusObservation, { snapshot: "present" }>;
type ProblemObservation = Exclude<StatusObservation, { snapshot: "present" }>;

function isOutOfOrder(state: SubagentStatusState, updatedAt: number, sequence: number): boolean {
  const lastAt = state.lastActivityAtMs;
  const lastSequence = state.lastActivitySequence;
  if (lastAt != null && (
    updatedAt < lastAt ||
    (updatedAt === lastAt && lastSequence != null && sequence < lastSequence)
  )) return true;

  const overrideAt = state.localOverrideAtMs;
  const overrideSequence = state.localOverrideSequence;
  return overrideAt != null && (
    updatedAt < overrideAt ||
    (updatedAt === overrideAt && overrideSequence != null && sequence <= overrideSequence)
  );
}

function recordSnapshotProblem(
  state: SubagentStatusState,
  observation: ProblemObservation,
  now: number,
): SubagentStatusState {
  return {
    ...state,
    firstObservationAtMs: state.firstObservationAtMs ?? now,
    snapshotState: observation.snapshot,
    snapshotProblemSinceMs: state.snapshotProblemSinceMs ?? now,
    snapshotError: observation.snapshotError ?? null,
  };
}

export function observeStatus(
  state: SubagentStatusState,
  observation: StatusObservation,
  now: number,
): SubagentStatusState {
  if (state.source === "claude") return state;
  if (observation.snapshot !== "present") return recordSnapshotProblem(state, observation, now);
  if (isOutOfOrder(state, observation.updatedAt, observation.sequence)) return state;
  return acceptActivity(state, observation, now);
}

function acceptActivity(
  state: SubagentStatusState,
  observation: PresentObservation,
  now: number,
): SubagentStatusState {
  const updatedAt = observation.updatedAt;
  const sequence = observation.sequence;
  const phase = observation.phase;
  const activeNow = phase === "active";
  const activeSinceMs = activeNow
    ? observation.activeSince ?? state.activeSinceMs ?? updatedAt
    : null;
  const waitingSinceMs = phase === "waiting"
    ? observation.waitingSince ?? state.waitingSinceMs ?? updatedAt
    : null;

  return {
    ...state,
    firstObservationAtMs: state.firstObservationAtMs ?? now,
    lastActivityAtMs: updatedAt,
    lastActivitySequence: sequence,
    activeNow,
    activeSinceMs,
    activeScope: activeNow ? observation.activeScope ?? null : null,
    waitingSinceMs,
    phase,
    latestEvent: observation.latestEvent ?? null,
    activityLabel: observation.activityLabel ?? null,
    questionPending: observation.questionPending === true,
    snapshotState: "present",
    snapshotProblemSinceMs: null,
    snapshotError: null,
    localOverrideAtMs: null,
    localOverrideSequence: null,
  };
}

export function observeClaudeStatus(
  state: SubagentStatusState,
  herdrStatus: ClaudeHerdrStatus,
  questionPending: boolean,
): SubagentStatusState {
  if (state.source !== "claude") return state;
  return { ...state, herdrStatus, questionPending };
}

export type LocalStatusAction = "interrupt" | "steer";

const LOCAL_ACTION_LABELS: Record<LocalStatusAction, { latestEvent: string; activityLabel: string }> = {
  interrupt: { latestEvent: "interrupt_requested", activityLabel: "interrupted" },
  steer: { latestEvent: "steer_requested", activityLabel: "steered" },
};

function applyLocalOverride(
  state: SubagentStatusState,
  now: number,
  action: LocalStatusAction,
): SubagentStatusState {
  if (state.source === "claude") return state;

  const at = Math.max(now, state.lastActivityAtMs ?? now);
  const { latestEvent, activityLabel } = LOCAL_ACTION_LABELS[action];
  return {
    ...state,
    firstObservationAtMs: state.firstObservationAtMs ?? now,
    lastActivityAtMs: at,
    localOverrideAtMs: at,
    localOverrideSequence: state.lastActivitySequence,
    activeNow: false,
    activeSinceMs: null,
    activeScope: null,
    waitingSinceMs: at,
    phase: "waiting",
    latestEvent,
    activityLabel,
    questionPending: false,
    snapshotState: "present",
    snapshotProblemSinceMs: null,
    snapshotError: null,
    currentKind: "waiting",
  };
}

export function forceStatusAfterInterrupt(state: SubagentStatusState, now: number): SubagentStatusState {
  return applyLocalOverride(state, now, "interrupt");
}

export function forceStatusAfterSteer(state: SubagentStatusState, now: number): SubagentStatusState {
  return applyLocalOverride(state, now, "steer");
}

type ClassifiedStatus = Pick<StatusSnapshot, "kind" | "statusLabel">;

function startupWindowExpired(state: SubagentStatusState, now: number): boolean {
  const referenceMs = state.firstObservationAtMs ?? state.startTimeMs;
  return Math.max(0, now - referenceMs) >= SNAPSHOT_STALLED_AFTER_MS;
}

function classifyPresentState(state: SubagentStatusState, now: number): ClassifiedStatus {
  if (state.activeNow || state.phase === "active") return { kind: "active", statusLabel: null };
  if (state.phase === "waiting") return { kind: "waiting", statusLabel: null };
  if (state.phase === "done") return { kind: "waiting", statusLabel: "done" };
  return { kind: startupWindowExpired(state, now) ? "stalled" : "starting", statusLabel: null };
}

function classifyProblemState(state: SubagentStatusState, now: number): ClassifiedStatus {
  const problemLabel = state.snapshotState === "wrong-id" ? "wrong activity id" : null;
  const hasValidSnapshot = state.lastActivityAtMs != null;

  if (!hasValidSnapshot) {
    return startupWindowExpired(state, now)
      ? { kind: "stalled", statusLabel: problemLabel }
      : { kind: "starting", statusLabel: null };
  }

  const problemSinceMs = state.snapshotProblemSinceMs ?? now;
  const problemMs = Math.max(0, now - problemSinceMs);
  if (problemMs >= SNAPSHOT_STALLED_AFTER_MS) return { kind: "stalled", statusLabel: problemLabel };

  const lastHealthyKind = state.activeNow
    ? "active"
    : state.waitingSinceMs != null || state.phase === "done"
      ? "waiting"
      : state.currentKind === "stalled"
        ? "starting"
        : state.currentKind;
  return { kind: lastHealthyKind, statusLabel: problemLabel };
}

export function classifyStatus(state: SubagentStatusState, now: number): StatusSnapshot {
  const since = (ms: number | null) => (ms == null ? null : formatElapsedDuration(now - ms));
  const elapsedText = formatElapsedDuration(Math.max(0, now - state.startTimeMs));

  if (state.source === "claude") {
    return {
      kind: "running",
      elapsedText,
      activeDurationText: null,
      activeScope: null,
      waitingDurationText: null,
      activityLabel: null,
      snapshotProblemText: null,
      statusLabel: null,
    };
  }

  const { kind, statusLabel } = state.snapshotState === "present"
    ? classifyPresentState(state, now)
    : classifyProblemState(state, now);

  return {
    kind,
    elapsedText,
    activeDurationText: since(state.activeSinceMs),
    activeScope: state.activeScope,
    waitingDurationText: since(state.waitingSinceMs),
    activityLabel: state.activityLabel,
    snapshotProblemText: since(state.snapshotProblemSinceMs),
    statusLabel,
  };
}

export function statusNotification(
  latched: SubagentStatusKind,
  computed: SubagentStatusKind,
): SubagentStatusTransition {
  if (latched !== "stalled") return computed === "stalled" ? "stalled" : null;
  return computed === "active" || computed === "waiting" ? "recovered" : null;
}

export function advanceStatusState(
  state: SubagentStatusState,
  now: number,
): {
  nextState: SubagentStatusState;
  snapshot: StatusSnapshot;
  transition: SubagentStatusTransition;
} {
  const snapshot = classifyStatus(state, now);
  const transition = statusNotification(state.currentKind, snapshot.kind);

  return {
    snapshot,
    transition,
    nextState: {
      ...state,
      currentKind: snapshot.kind,
    },
  };
}

export function formatTransitionLine(
  name: string,
  snapshot: StatusSnapshot,
  transition: Exclude<SubagentStatusTransition, null>,
): string {
  const after = (text: string | null) => (text ? ` ${text}` : "");
  const prefix = `${normalizeStatusName(name)} running ${snapshot.elapsedText}`;

  if (transition === "stalled") {
    const detail = snapshot.statusLabel ? ` (${snapshot.statusLabel})` : "";
    return boundStatusLine(`${prefix}, stalled${after(snapshot.snapshotProblemText)}${detail}.`);
  }
  if (snapshot.kind === "waiting") {
    return boundStatusLine(`${prefix}, recovered; waiting${after(snapshot.waitingDurationText)}.`);
  }
  const label = snapshot.activityLabel ?? snapshot.activeScope;
  const active = label ? `active (${label}${after(snapshot.activeDurationText)})` : "active";
  return boundStatusLine(`${prefix}, recovered; ${active}.`);
}

export function capStatusLines(lines: string[], lineLimit: number): CappedStatusLines {
  const visibleLines = lines.slice(0, lineLimit);
  return {
    visibleLines,
    overflow: Math.max(0, lines.length - visibleLines.length),
  };
}

export function formatStatusAggregate(lines: string[], lineLimit: number): string {
  const { visibleLines, overflow } = capStatusLines(lines, lineLimit);
  const bulletLines = visibleLines.map((line) => `• ${line}`);
  if (overflow > 0) bulletLines.push(`• +${overflow} more running.`);
  return `Subagent status:\n${bulletLines.join("\n")}`;
}
