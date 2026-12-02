import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  getSubagentActivityFile,
  readSubagentActivityFile,
  type ActivityReadResult,
  type SubagentActivityState,
} from "./activity.ts";
import type { RunMetadata } from "./lifecycle.ts";
import { getSessionId, readNameRegistry, type NameRegistryEntry } from "./session.ts";
import {
  classifyStatus,
  createStatusState,
  observeStatus,
  type StatusIconSet,
  type StatusObservation,
  type SubagentStatusState,
} from "./status.ts";
import { readRunUsage, type RunUsageSnapshot } from "./usage.ts";
import { displayableProfileIcon, type WidgetRow, type WidgetStatusKind } from "./widget.ts";

export const DEFAULT_PROFILE_ICONS: Readonly<Record<string, string>> = {
  worker: "\u{F0AD}",
  "cc-worker": "\u{F0AD}",
  scout: "\u{F002}",
  "gh-scout": "\u{F09B}",
  researcher: "\u{F0AC}",
  writer: "\u{F040}",
  architect: "\u{F0E8}",
  tasker: "\u{F0AE}",
  reviewer: "\u{F06E}",
  "cc-reviewer": "\u{F06E}",
};

export function parseProfileIcon(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  let icon = value.trim();
  const quoted = icon.match(/^(["'])(.*)\1$/su);
  if (quoted) icon = quoted[2];
  return displayableProfileIcon(icon, "nerd") || undefined;
}

export function resolveProfileIcon(
  profile: string | undefined,
  customIcon: string | undefined,
  icons: StatusIconSet,
  profileIcons: boolean,
): string | undefined {
  if (!profileIcons) return undefined;
  const custom = displayableProfileIcon(customIcon, icons);
  if (custom) return custom;
  if (icons !== "nerd" || !profile) return undefined;
  return Object.hasOwn(DEFAULT_PROFILE_ICONS, profile) ? DEFAULT_PROFILE_ICONS[profile] : undefined;
}

function activityLabel(activity: SubagentActivityState): string | undefined {
  if (activity.phase !== "active") return undefined;
  if (activity.activeScope === "tool") return activity.toolName ?? "tool";
  return activity.activeScope;
}

export function statusObservationFromActivity(read: ActivityReadResult): StatusObservation {
  if (!read.ok) return { snapshot: read.reason, snapshotError: read.error };
  const { activity } = read;
  return {
    snapshot: "present",
    updatedAt: activity.updatedAt,
    sequence: activity.sequence,
    phase: activity.phase,
    activeScope: activity.activeScope,
    activeSince: activity.activeSince,
    waitingSince: activity.waitingSince,
    latestEvent: activity.latestEvent,
    activityLabel: activityLabel(activity),
    // ask_question returns before the turn ends, so its tool name outlasts the ask_question event itself.
    questionPending: activity.phase === "waiting" &&
      (activity.latestEvent === "ask_question" || activity.toolName === "ask_question"),
  };
}

function claudeRowFields(state: SubagentStatusState): { kind: WidgetStatusKind; activity: string | null } {
  if (state.herdrStatus === "blocked") return { kind: "attention", activity: "blocked on a dialog" };
  if (state.questionPending) return { kind: "attention", activity: "needs reply" };
  if (state.herdrStatus === "working") return { kind: "active", activity: "working" };
  if (state.herdrStatus === "idle") return { kind: "waiting", activity: "idle" };
  if (state.herdrStatus === "unavailable") return { kind: "running", activity: "status unavailable" };
  return { kind: "running", activity: null };
}

export function statusRowFields(
  state: SubagentStatusState,
  now: number,
  statusEnabled: boolean,
): { kind: WidgetStatusKind; activity: string | null } {
  if (!statusEnabled) return { kind: "running", activity: null };
  if (state.source === "claude") return claudeRowFields(state);
  const snapshot = classifyStatus(state, now);
  if (snapshot.kind === "active") return { kind: "active", activity: snapshot.activityLabel ?? snapshot.activeScope };
  if (snapshot.kind === "waiting" && state.questionPending) return { kind: "attention", activity: "needs reply" };
  return { kind: snapshot.kind, activity: snapshot.statusLabel };
}

export function formatElapsedClock(startTime: number | undefined, now: number): string {
  if (typeof startTime !== "number" || !Number.isFinite(startTime) || startTime <= 0) return "";
  const seconds = Math.max(0, Math.floor((now - startTime) / 1000));
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const TREE_GLYPHS = {
  box: { branch: "├─ ", last: "└─ ", pipe: "│  ", blank: "   " },
  ascii: { branch: "|- ", last: "`- ", pipe: "|  ", blank: "   " },
};

export function buildTreePrefix(lastFlags: readonly boolean[], icons: StatusIconSet): string {
  if (lastFlags.length === 0) return "";
  const glyphs = icons === "ascii" ? TREE_GLYPHS.ascii : TREE_GLYPHS.box;
  const ancestors = lastFlags.slice(0, -1).map((last) => (last ? glyphs.blank : glyphs.pipe));
  return ancestors.join("") + (lastFlags[lastFlags.length - 1] ? glyphs.last : glyphs.branch);
}

export const MAX_TREE_DEPTH = 8;
export const MAX_TREE_ENTRIES = 500;
export const TREE_USAGE_REFRESH_MS = 5000;

export interface TreeRoot {
  id: string;
  sessionFile: string;
  cli?: string;
}

export interface TreeRowOptions {
  icons: StatusIconSet;
  profileIcons: boolean;
  statusEnabled: boolean;
}

interface NodeCache {
  statusState: SubagentStatusState;
  usage?: RunUsageSnapshot;
  usageCheckedAt?: number;
}

interface TreeNode {
  key: string;
  name: string;
  profile?: string;
  icon?: string;
  startTime?: number;
  live: boolean;
  watching: boolean;
  cache?: NodeCache;
  children: TreeNode[];
}

function pathKey(path: string): string {
  const absolute = resolve(path);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function validString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

type TreeCli = "pi" | "claude" | "unknown";

interface EntryRun {
  meta?: RunMetadata;
  cli: TreeCli;
}

function entryRun(entry: NameRegistryEntry): EntryRun {
  const claudeRecord = !!entry.claude && typeof entry.claude === "object";
  const fallback: EntryRun = { cli: claudeRecord ? "claude" : "pi" };
  const meta = entry.runMetadata as unknown;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || !validString(entry.runId)) return fallback;
  const m = meta as Record<string, unknown>;
  if (m.runId !== entry.runId) return fallback;
  const valid = m.version === 1 && (m.cli === "pi" || m.cli === "claude") &&
    typeof m.startTime === "number" && Number.isFinite(m.startTime) && m.startTime > 0 &&
    Number.isInteger(m.transcriptOffset) && (m.transcriptOffset as number) >= 0;
  return valid ? { meta: meta as RunMetadata, cli: m.cli as "pi" | "claude" } : { cli: "unknown" };
}

function compareNodes(a: TreeNode, b: TreeNode): number {
  const at = a.startTime ?? Number.POSITIVE_INFINITY;
  const bt = b.startTime ?? Number.POSITIVE_INFINITY;
  if (at !== bt) return at < bt ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

function pruneFinished(nodes: TreeNode[]): TreeNode[] {
  const kept: TreeNode[] = [];
  for (const node of nodes) {
    node.children = pruneFinished(node.children);
    if (node.live || node.children.length > 0) kept.push(node);
  }
  return kept.sort(compareNodes);
}

export class SubagentTreeCollector {
  private trees = new Map<string, TreeNode[]>();
  private nodeCache = new Map<string, NodeCache>();
  private sessionIds = new Map<string, string>();

  refresh(roots: readonly TreeRoot[], now = Date.now(), selfSessionFile?: string): void {
    const visitedSessions = new Set<string>();
    const visitedArtifactDirs = new Set<string>();
    if (selfSessionFile) visitedSessions.add(pathKey(selfSessionFile));
    for (const root of roots) visitedSessions.add(pathKey(root.sessionFile));

    const seenCacheKeys = new Set<string>();
    const budget = { entries: MAX_TREE_ENTRIES };
    const trees = new Map<string, TreeNode[]>();

    const collect = (sessionFile: string, sessionId: string | undefined, depth: number, spawnerWatching: boolean): TreeNode[] => {
      if (depth > MAX_TREE_DEPTH) return [];
      const id = sessionId ?? this.sessionIdFor(sessionFile);
      if (!id) return [];
      const artifactDir = join(dirname(sessionFile), "artifacts", id);
      const dirKey = pathKey(artifactDir);
      if (visitedArtifactDirs.has(dirKey)) return [];
      visitedArtifactDirs.add(dirKey);

      const nodes: TreeNode[] = [];
      for (const [name, entry] of Object.entries(readNameRegistry(artifactDir))) {
        if (budget.entries <= 0) break;
        budget.entries -= 1;
        if (!entry || typeof entry !== "object" || !validString(entry.sessionFile)) continue;
        const childSession = resolve(entry.sessionFile);
        const sessionKey = pathKey(childSession);
        if (visitedSessions.has(sessionKey)) continue;
        visitedSessions.add(sessionKey);

        const run = entryRun(entry);
        const node = this.readNode(artifactDir, dirKey, name, entry, run, spawnerWatching, now, seenCacheKeys);
        if (run.cli === "pi") {
          const childId = validString(entry.sessionId) ? entry.sessionId : undefined;
          node.children = collect(childSession, childId, depth + 1, node.watching);
        }
        nodes.push(node);
      }
      return nodes;
    };

    for (const root of roots) {
      trees.set(root.id, root.cli === "claude" ? [] : pruneFinished(collect(resolve(root.sessionFile), undefined, 1, true)));
    }

    for (const key of this.nodeCache.keys()) {
      if (!seenCacheKeys.has(key)) this.nodeCache.delete(key);
    }
    this.trees = trees;
  }

  rowsFor(rootId: string, now: number, options: TreeRowOptions): WidgetRow[] {
    const rows: WidgetRow[] = [];
    const walk = (nodes: TreeNode[], lastFlags: boolean[]) => {
      nodes.forEach((node, index) => {
        const flags = [...lastFlags, index === nodes.length - 1];
        rows.push(this.rowFor(node, flags, now, options));
        walk(node.children, flags);
      });
    };
    walk(this.trees.get(rootId) ?? [], []);
    return rows;
  }

  private rowFor(node: TreeNode, lastFlags: boolean[], now: number, options: TreeRowOptions): WidgetRow {
    const base = {
      profile: node.profile,
      name: node.name,
      profileIcon: resolveProfileIcon(node.profile, node.icon, options.icons, options.profileIcons),
      treePrefix: buildTreePrefix(lastFlags, options.icons),
    };
    if (!node.live || !node.cache) return { ...base, kind: "finished", activity: null, elapsed: "", usage: null };
    return {
      ...base,
      ...statusRowFields(node.cache.statusState, now, options.statusEnabled),
      elapsed: formatElapsedClock(node.startTime, now),
      usage: node.cache.usage?.usage ?? null,
    };
  }

  private sessionIdFor(sessionFile: string): string | undefined {
    const key = pathKey(sessionFile);
    const cached = this.sessionIds.get(key);
    if (cached) return cached;
    const id = existsSync(sessionFile) ? getSessionId(sessionFile) : null;
    if (id) this.sessionIds.set(key, id);
    return id ?? undefined;
  }

  private readNode(
    artifactDir: string,
    dirKey: string,
    name: string,
    entry: NameRegistryEntry,
    run: EntryRun,
    spawnerWatching: boolean,
    now: number,
    seenCacheKeys: Set<string>,
  ): TreeNode {
    const { meta, cli } = run;
    const runId = validString(entry.runId) ? entry.runId : undefined;
    const startTime = meta?.startTime;
    const node: TreeNode = {
      key: `${dirKey}\0${name}\0${runId ?? ""}`,
      name,
      profile: validString(meta?.profile) ? meta.profile : undefined,
      icon: validString(meta?.icon) ? meta.icon : undefined,
      startTime,
      live: false,
      watching: false,
      children: [],
    };

    const registryRunning = typeof entry.running === "boolean" ? entry.running : undefined;
    if (registryRunning === false || !runId) return node;

    let read: ActivityReadResult | undefined;
    if (cli === "pi") {
      const activityFile = validString(entry.activityFile)
        ? entry.activityFile
        : validString(meta?.activityFile)
          ? meta.activityFile
          : getSubagentActivityFile(artifactDir, runId);
      read = readSubagentActivityFile(activityFile, runId);
    }
    const activityRunning = read?.ok ? read.activity.phase !== "done" : undefined;
    if (registryRunning === true) {
      node.live = spawnerWatching || activityRunning !== false;
    } else {
      node.live = activityRunning ?? false;
    }
    node.watching = node.live && (spawnerWatching || activityRunning === true);
    if (!node.live) return node;

    seenCacheKeys.add(node.key);
    let cache = this.nodeCache.get(node.key);
    if (!cache) {
      cache = {
        statusState: createStatusState({ source: cli === "claude" ? "claude" : "pi", startTimeMs: startTime ?? now }),
      };
      this.nodeCache.set(node.key, cache);
    }
    if (read) cache.statusState = observeStatus(cache.statusState, statusObservationFromActivity(read), now);
    this.refreshUsage(cache, entry, meta, cli, now);
    node.cache = cache;
    return node;
  }

  private refreshUsage(
    cache: NodeCache,
    entry: NameRegistryEntry,
    meta: RunMetadata | undefined,
    cli: TreeCli,
    now: number,
  ): void {
    if (cache.usageCheckedAt !== undefined && now - cache.usageCheckedAt < TREE_USAGE_REFRESH_MS) return;
    cache.usageCheckedAt = now;
    const usageFile = validString(entry.usageFile) ? entry.usageFile : validString(meta?.usageFile) ? meta.usageFile : undefined;
    if (cli === "unknown") return;
    if (cli === "claude" && !usageFile) return;
    if (cli === "pi" && !meta) return;
    cache.usage = readRunUsage({
      sessionFile: resolve(entry.sessionFile),
      startEntryCount: cli === "claude" ? 0 : meta!.transcriptOffset,
      usageFile,
    }, cache.usage);
  }
}
