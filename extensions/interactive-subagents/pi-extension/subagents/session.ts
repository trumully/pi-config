import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import type { RunMetadata } from "./lifecycle.ts";
import { processIsAlive } from "./lifecycle.ts";
import { createExclusiveFile, isAlreadyExists, withExclusiveFile, type ExclusiveFile } from "./lock.ts";

export interface SessionEntry {
  type: string;
  id: string;
  parentId?: string;
  [key: string]: unknown;
}

export interface MessageEntry extends SessionEntry {
  type: "message";
  message: {
    role: "user" | "assistant" | "toolResult";
    content: Array<{ type: string; text?: string; [key: string]: unknown }>;
  };
}

export type SeededSubagentSessionMode = "lineage-only" | "fork";

function readNonBlankLines(path: string): string[] {
  return readFileSync(path, "utf8").split("\n").filter((line) => line.trim());
}

function getForkContentLines(parentSessionFile: string): string[] {
  const lines = readNonBlankLines(parentSessionFile);

  let truncateAt = lines.length;
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const entry = JSON.parse(lines[i]);
      if (entry.type === "message" && entry.message?.role === "user") {
        truncateAt = i;
        break;
      }
    } catch {
    }
  }

  return lines.slice(0, truncateAt).filter((line) => {
    try {
      return JSON.parse(line).type !== "session";
    } catch {
      return true;
    }
  });
}

export function seedSubagentSessionFile(params: {
  mode: SeededSubagentSessionMode;
  parentSessionFile: string;
  childSessionFile: string;
  childCwd: string;
}): void {
  const header = {
    type: "session",
    version: 3,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    cwd: params.childCwd,
    parentSession: params.parentSessionFile,
  };
  const contentLines =
    params.mode === "fork" ? getForkContentLines(params.parentSessionFile) : [];
  const inheritedEntryIds = contentLines.flatMap((line) => {
    try {
      const entry = JSON.parse(line);
      return typeof entry.id === "string" ? [entry.id] : [];
    } catch { return []; }
  });
  const lines = [JSON.stringify({ ...header, inheritedEntryIds }), ...contentLines];

  mkdirSync(dirname(params.childSessionFile), { recursive: true });
  writeFileSync(params.childSessionFile, lines.join("\n") + "\n", "utf8");
}

export interface SubagentLoadout {
  agent: string | null;
  toolAllowlist: string | null;
  model: string | null;
  thinking: string | null;
  systemPromptMode: "append" | "replace" | null;
  identity: string | null;
  spawnable: string[] | null;
  autoExit: boolean;
  cwd: string | null;
  agentDir: string | null;
}

export function loadoutSidecarPath(sessionFile: string): string {
  return `${sessionFile}.loadout.json`;
}

export function writeSubagentLoadout(sessionFile: string, loadout: SubagentLoadout): void {
  try {
    writeFileSync(loadoutSidecarPath(sessionFile), JSON.stringify(loadout), "utf8");
  } catch {
  }
}

export function readSubagentLoadout(sessionFile: string): SubagentLoadout | null {
  try {
    const parsed = JSON.parse(readFileSync(loadoutSidecarPath(sessionFile), "utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    return parsed as SubagentLoadout;
  } catch {
    return null;
  }
}

export interface NameRegistryEntry {
  sessionFile: string;
  sessionId: string | null;
  activityFile?: string;
  usageFile?: string;
  running?: boolean;
  runId?: string;
  taskBrief?: string;
  runMetadata?: RunMetadata;
  claude?: ClaudeResumeRecord;
}

export interface ClaudeResumeRecord {
  launch: {
    cwd: string;
    model: string | null;
    effort: string | null;
    systemPromptFile: string | null;
    plugin: boolean;
  };
  sessionId?: string;
  transcriptPath?: string;
}

export type NameRegistry = Record<string, NameRegistryEntry>;

export function nameRegistryPath(artifactDir: string): string {
  return join(artifactDir, "subagent-registry.json");
}

export function readNameRegistry(artifactDir: string): NameRegistry {
  try {
    const parsed = JSON.parse(readFileSync(nameRegistryPath(artifactDir), "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as NameRegistry;
  } catch {
    return {};
  }
}

const REMOVE_ENTRY = Symbol("remove registry entry");

function mutateRegisteredName(
  artifactDir: string,
  name: string,
  mutate: (entry: NameRegistryEntry | null) => NameRegistryEntry | null | typeof REMOVE_ENTRY,
): NameRegistryEntry | typeof REMOVE_ENTRY | null {
  mkdirSync(artifactDir, { recursive: true });
  const p = nameRegistryPath(artifactDir);
  const lock = `${p}.lock`;
  const guard = `${lock}.guard`;
  let guardFile: ExclusiveFile;
  try {
    guardFile = createExclusiveFile(guard);
  } catch (error) {
    if (isAlreadyExists(error)) throw new Error(`Subagent registry is locked by another writer (${lock}).`);
    throw new Error(`Could not lock subagent registry (${lock}): ${(error as Error)?.message ?? error}`);
  }
  return withExclusiveFile(guardFile, () => {
    if (existsSync(lock)) {
      let ownerPid: number | undefined;
      try { ownerPid = JSON.parse(readFileSync(lock, "utf8")).pid; } catch {}
      if (!Number.isInteger(ownerPid)) throw new Error(`Subagent registry lock is unreadable (${lock}).`);
      if (processIsAlive(ownerPid!)) throw new Error(`Subagent registry is locked by process ${ownerPid}.`);
      unlinkSync(lock);
    }
    return withExclusiveFile(createExclusiveFile(lock), () => {
      const registry = readNameRegistry(artifactDir);
      const entry = mutate(registry[name] ?? null);
      if (!entry) return null;
      if (entry === REMOVE_ENTRY) delete registry[name];
      else registry[name] = entry;
      const tmp = `${p}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
      writeFileSync(tmp, JSON.stringify(registry, null, 2), "utf8");
      renameSync(tmp, p);
      return entry;
    });
  });
}

export function registerName(artifactDir: string, name: string, entry: NameRegistryEntry): void {
  mutateRegisteredName(artifactDir, name, () => entry);
}

export function claimRegisteredRun(
  artifactDir: string, name: string, entry: NameRegistryEntry, prior?: NameRegistryEntry,
): void {
  mutateRegisteredName(artifactDir, name, (current) => {
    if (prior ? !current || current.runId !== prior.runId || current.sessionFile !== prior.sessionFile : !!current) {
      throw new Error(`Subagent registry changed for "${name}"; refusing to replace another run.`);
    }
    return entry;
  });
}

export function updateRegisteredRun(
  artifactDir: string, name: string, runId: string, updates: Partial<NameRegistryEntry>,
): boolean {
  return !!mutateRegisteredName(artifactDir, name, (current) =>
    current?.runId === runId ? { ...current, ...updates } : null,
  );
}

export function restoreRegisteredRun(
  artifactDir: string, name: string, runId: string, prior: NameRegistryEntry | null,
): boolean {
  return !!mutateRegisteredName(artifactDir, name, (current) =>
    current?.runId === runId ? (prior ?? REMOVE_ENTRY) : null,
  );
}

export function finishRegisteredRun(artifactDir: string, name: string, runId: string): boolean {
  return !!mutateRegisteredName(artifactDir, name, (current) => {
    if (current?.runId !== runId) return null;
    return {
      ...current, running: false,
      ...(current.runMetadata ? { runMetadata: { ...current.runMetadata, state: "finished" as const } } : {}),
    };
  });
}

export function resolveNameInRegistry(
  artifactDir: string,
  name: string,
): NameRegistryEntry | null {
  const entry = readNameRegistry(artifactDir)[name];
  return entry && typeof entry.sessionFile === "string" ? entry : null;
}

function readFirstLine(path: string, maxBytes = 65536): string | null {
  let fd: number | undefined;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const bytes = readSync(fd, buf, 0, maxBytes, 0);
    if (bytes <= 0) return null;
    const nl = buf.indexOf(0x0a);
    const end = nl === -1 || nl >= bytes ? bytes : nl;
    return buf.toString("utf8", 0, end);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { closeSync(fd); } catch {}
  }
}

export function getSessionId(sessionFile: string): string | null {
  const firstLine = readFirstLine(sessionFile)?.trim();
  if (!firstLine) return null;
  try {
    const entry = JSON.parse(firstLine) as { type?: string; id?: string };
    return entry.type === "session" && typeof entry.id === "string" ? entry.id : null;
  } catch {
    return null;
  }
}

export function getInheritedSessionEntryIds(sessionFile: string): Set<string> {
  const firstLine = readFirstLine(sessionFile)?.trim();
  if (!firstLine) return new Set();

  let parentSessionFile: string | undefined;
  try {
    const header = JSON.parse(firstLine) as { parentSession?: unknown; inheritedEntryIds?: unknown };
    if (Array.isArray(header.inheritedEntryIds) && header.inheritedEntryIds.every((id) => typeof id === "string")) {
      return new Set(header.inheritedEntryIds as string[]);
    }
    if (typeof header.parentSession === "string") parentSessionFile = header.parentSession;
  } catch {
    return new Set();
  }
  if (!parentSessionFile) return new Set();

  const ids = new Set<string>();
  try {
    for (const line of readFileSync(parentSessionFile, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { id?: unknown };
        if (typeof entry.id === "string") ids.add(entry.id);
      } catch {
      }
    }
  } catch {
    throw new Error("Cannot separate inherited usage without the parent transcript");
  }
  return ids;
}

export function countSessionEntryLines(sessionFile: string): number {
  try {
    return readNonBlankLines(sessionFile).length;
  } catch {
    return 0;
  }
}

export function getNewEntries(sessionFile: string, afterLine: number): SessionEntry[] {
  return readNonBlankLines(sessionFile).slice(afterLine).map((line) => JSON.parse(line) as SessionEntry);
}

export function findLastAssistantMessage(entries: SessionEntry[]): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type !== "message") continue;
    const msg = entry as MessageEntry;
    if (msg.message.role !== "assistant") continue;

    const texts = msg.message.content
      .filter((block) => block.type === "text" && typeof block.text === "string" && block.text.trim() !== "")
      .map((block) => block.text as string);
    if (texts.length > 0) return texts.join("\n");

    const stopReason = (msg.message as { stopReason?: unknown }).stopReason;
    const errorMessage = (msg.message as { errorMessage?: unknown }).errorMessage;
    if (
      stopReason === "error" &&
      typeof errorMessage === "string" &&
      errorMessage.trim() !== ""
    ) {
      return `Subagent error: ${errorMessage.trim()}`;
    }
  }
  return null;
}

export interface SessionStats {
  model: string | null;
  toolCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  contextTokens: number;
  cost: number;
  usageAvailable: boolean;
  inputAvailable: boolean;
  outputAvailable: boolean;
  costAvailable: boolean;
  costComplete?: boolean;
  compactionCount: number;
}

export interface SessionStatsOptions {
  excludeEntryIds?: ReadonlySet<string>;
  afterEntryCount?: number;
  optionalUsageMissingIsFree?: boolean;
}

export function readSessionEntries(sessionFile: string): SessionEntry[] | null {
  try {
    return readNonBlankLines(sessionFile).map((line) => JSON.parse(line) as SessionEntry);
  } catch {
    return null;
  }
}

export function summarizeSessionStats(
  sessionFile: string,
  options: SessionStatsOptions = {},
): SessionStats | null {
  const entries = readSessionEntries(sessionFile);
  return entries ? summarizeSessionEntries(entries, options) : null;
}

export function summarizeSessionEntries(
  entries: readonly SessionEntry[],
  options: SessionStatsOptions = {},
): SessionStats {
  const stats: SessionStats = {
    model: null,
    toolCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    contextTokens: 0,
    cost: 0,
    usageAvailable: false,
    inputAvailable: false,
    outputAvailable: false,
    costAvailable: false,
    costComplete: true,
    compactionCount: 0,
  };

  const addOptionalUsage = (value: unknown): void => {
    if (value === undefined && options.optionalUsageMissingIsFree) return;
    addUsage(value);
  };
  const addUsage = (value: unknown): void => {
    if (!value || typeof value !== "object") {
      stats.costComplete = false;
      return;
    }
    const usage = value as Record<string, unknown>;
    const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
    if (typeof usage.input === "number" && Number.isFinite(usage.input)) stats.inputAvailable = true;
    if (typeof usage.output === "number" && Number.isFinite(usage.output)) stats.outputAvailable = true;
    stats.usageAvailable ||= stats.inputAvailable || stats.outputAvailable;
    stats.inputTokens += num(usage.input);
    stats.outputTokens += num(usage.output);
    stats.cacheReadTokens += num(usage.cacheRead);
    stats.cacheWriteTokens += num(usage.cacheWrite);
    const cost = usage.cost;
    const total = cost && typeof cost === "object" ? (cost as Record<string, unknown>).total : undefined;
    if (typeof total === "number" && Number.isFinite(total) && total >= 0) {
      stats.costAvailable = true;
      stats.cost += total;
    } else {
      stats.costComplete = false;
    }
  };

  for (const [entryIndex, entry] of entries.entries()) {
    if (entryIndex < (options.afterEntryCount ?? 0)) continue;
    if (options.excludeEntryIds?.has(entry.id)) continue;
    if (entry.type === "compaction") stats.compactionCount++;
    if (entry.type === "model_change") {
      const modelId = (entry as { modelId?: unknown }).modelId;
      if (typeof modelId === "string" && modelId) stats.model = modelId;
      continue;
    }
    if (entry.type === "usage") {
      addUsage(entry.usage);
      continue;
    }
    if (entry.type === "branch_summary" || entry.type === "compaction") {
      addOptionalUsage(entry.usage);
      continue;
    }
    if (entry.type !== "message") continue;
    const msg = (entry as MessageEntry).message as MessageEntry["message"] & {
      model?: unknown;
      usage?: Record<string, unknown>;
    };

    if (msg.role === "assistant") {
      if (typeof msg.model === "string" && msg.model) stats.model = msg.model;
      for (const block of msg.content) {
        if (block.type === "toolCall") stats.toolCount++;
      }
      addUsage(msg.usage);
      const total = msg.usage?.totalTokens;
      if (typeof total === "number" && Number.isFinite(total) && total > 0) {
        stats.contextTokens = total;
      }
    } else if (msg.role === "toolResult") {
      addOptionalUsage(msg.usage);
    }
  }

  return stats;
}
