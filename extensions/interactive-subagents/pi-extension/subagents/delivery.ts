import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface DeliveryItem {
  id: string;
  customType: string;
  content: string;
  details: Record<string, unknown>;
  createdAt: number;
}

export interface DeliveryStore {
  put(item: DeliveryItem): boolean;
  list(): DeliveryItem[];
  remove(id: string): void;
}

const MAILBOX_VERSION = 1;

function fileNameFor(id: string): string {
  return `${createHash("sha256").update(id).digest("hex").slice(0, 32)}.json`;
}

export function createFileDeliveryStore(dir: string): DeliveryStore {
  return {
    put(item) {
      const path = join(dir, fileNameFor(item.id));
      if (existsSync(path)) return false;
      mkdirSync(dir, { recursive: true });
      const temp = `${path}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(temp, `${JSON.stringify({ version: MAILBOX_VERSION, ...item })}\n`, "utf8");
      renameSync(temp, path);
      return true;
    },
    list() {
      if (!existsSync(dir)) return [];
      const items: DeliveryItem[] = [];
      for (const file of readdirSync(dir)) {
        if (!file.endsWith(".json")) continue;
        const path = join(dir, file);
        try {
          const data = JSON.parse(readFileSync(path, "utf8"));
          if (typeof data?.id !== "string" || typeof data?.customType !== "string" || typeof data?.content !== "string") {
            throw new Error("missing id, customType, or content");
          }
          items.push({
            id: data.id,
            customType: data.customType,
            content: data.content,
            details: data.details && typeof data.details === "object" ? data.details : {},
            createdAt: typeof data.createdAt === "number" ? data.createdAt : 0,
          });
        } catch (error: any) {
          try { renameSync(path, `${path}.corrupt`); } catch {}
          warnOnce(`corrupt:${path}`, `Set aside unreadable mailbox item ${path}: ${error?.message ?? String(error)}`);
        }
      }
      return items.sort((a, b) => a.createdAt - b.createdAt);
    },
    remove(id) {
      try { unlinkSync(join(dir, fileNameFor(id))); } catch (error: any) {
        if (error?.code !== "ENOENT") throw error;
      }
    },
  };
}

export function deliveryId(parentSessionId: string, runId: string, kind: string, suffix?: string): string {
  return [parentSessionId, runId, kind, ...(suffix ? [suffix] : [])].join(":");
}

export interface MailboxBinding {
  parentSessionId: string;
  store: DeliveryStore;
  send(item: DeliveryItem): void;
  getEntries(): readonly any[];
  isIdle(): boolean;
}

const RETRY_AFTER_MS = 30_000;

type ItemState = { phase: "in-flight"; sentAt: number } | { phase: "acknowledged" };

let binding: MailboxBinding | null = null;
const itemStates = new Map<string, ItemState>();
const warned = new Set<string>();

function returnToPending(id: string): void {
  if (itemStates.get(id)?.phase === "in-flight") itemStates.delete(id);
}

let retryTimer: ReturnType<typeof setTimeout> | undefined;

function cancelRetry(): void {
  if (retryTimer !== undefined) clearTimeout(retryTimer);
  retryTimer = undefined;
}

function scheduleRetry(): void {
  if (!binding || retryTimer !== undefined) return;
  retryTimer = setTimeout(() => {
    retryTimer = undefined;
    reconcilePersisted();
    replayPending();
  }, RETRY_AFTER_MS);
  retryTimer.unref?.();
}

export function warnOnce(key: string, message: string): void {
  if (warned.has(key)) return;
  warned.add(key);
  console.error(`[interactive-subagents] ${message}`);
}

export function bindMailbox(next: MailboxBinding): void {
  cancelRetry();
  if (binding?.parentSessionId !== next.parentSessionId) itemStates.clear();
  binding = next;
}

export function unbindMailbox(): void {
  cancelRetry();
  binding = null;
  itemStates.clear();
}

export function currentParentSessionId(): string | null {
  return binding?.parentSessionId ?? null;
}

function persistedDeliveryIds(target: MailboxBinding): Set<string> {
  const ids = new Set<string>();
  for (const entry of target.getEntries()) {
    if (entry?.type !== "custom_message") continue;
    const id = entry.details?.deliveryId;
    if (typeof id === "string") ids.add(id);
  }
  return ids;
}

function acknowledge(target: MailboxBinding, id: string): void {
  try {
    target.store.remove(id);
  } catch (error: any) {
    warnOnce(`remove:${id}`, `Could not remove acknowledged mailbox item ${id}: ${error?.message ?? String(error)}`);
  }
  itemStates.set(id, { phase: "acknowledged" });
}

function dispatch(target: MailboxBinding, item: DeliveryItem, persisted: Set<string>): void {
  if (persisted.has(item.id)) {
    acknowledge(target, item.id);
    return;
  }
  if (itemStates.has(item.id)) return;
  itemStates.set(item.id, { phase: "in-flight", sentAt: Date.now() });
  try {
    target.send(item);
  } catch (error: any) {
    returnToPending(item.id);
    warnOnce(`send:${item.id}`, `Could not hand mailbox item ${item.id} to Pi; it stays pending: ${error?.message ?? String(error)}`);
  }
  scheduleRetry();
}

export type EnqueueResult = "queued" | "duplicate" | "unbound";

export function enqueueDelivery(item: Omit<DeliveryItem, "createdAt">): EnqueueResult {
  const target = binding;
  if (!target) return "unbound";
  if (itemStates.get(item.id)?.phase === "acknowledged") return "duplicate";
  const full: DeliveryItem = { ...item, details: { ...item.details, deliveryId: item.id }, createdAt: Date.now() };
  const created = target.store.put(full);
  if (!created && itemStates.get(item.id)?.phase === "in-flight") return "duplicate";
  const persisted = persistedDeliveryIds(target);
  if (persisted.has(item.id)) {
    acknowledge(target, item.id);
    return "duplicate";
  }
  dispatch(target, full, persisted);
  return created ? "queued" : "duplicate";
}

function listItems(target: MailboxBinding): DeliveryItem[] | null {
  try {
    return target.store.list();
  } catch (error: any) {
    warnOnce("list", `Could not read the subagent mailbox: ${error?.message ?? String(error)}`);
    return null;
  }
}

export function reconcilePersisted(): void {
  const target = binding;
  if (!target) return;
  const items = listItems(target);
  if (!items?.length) return;
  const persisted = persistedDeliveryIds(target);
  for (const item of items) if (persisted.has(item.id)) acknowledge(target, item.id);
}

export function replayPending(now = Date.now()): void {
  const target = binding;
  if (!target) return;
  if (!target.isIdle()) {
    scheduleRetry();
    return;
  }
  const items = listItems(target);
  if (!items) {
    scheduleRetry();
    return;
  }
  if (items.length === 0) {
    cancelRetry();
    return;
  }
  scheduleRetry();
  const persisted = persistedDeliveryIds(target);
  for (const item of items) {
    const state = itemStates.get(item.id);
    if (state?.phase === "in-flight" && !persisted.has(item.id)) {
      if (now - state.sentAt < RETRY_AFTER_MS) continue;
      returnToPending(item.id);
    }
    dispatch(target, item, persisted);
  }
}

export function observeMessageEnd(message: any): void {
  if (message?.role !== "custom" || typeof message.details?.deliveryId !== "string") return;
  setTimeout(reconcilePersisted, 0);
}
