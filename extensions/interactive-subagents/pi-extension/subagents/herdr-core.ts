import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { canonicalSessionPath } from "./lifecycle.ts";

const execFileAsync = promisify(execFile);
const executionOptions = { encoding: "utf8" as const, timeout: 35_000, maxBuffer: 10 * 1024 * 1024, windowsHide: true };
const runner = fileURLToPath(new URL("./herdr-core-launcher.mjs", import.meta.url));

function piCliEntryPoint(): string {
  const runningEntryPoint = process.argv[1];
  if (runningEntryPoint) {
    let directory = dirname(runningEntryPoint);
    while (true) {
      try {
        const manifest = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
        if (manifest.name === "@earendil-works/pi-coding-agent") return runningEntryPoint;
      } catch {}
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
  }
  return join(dirname(fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent"))), "cli.js");
}

export interface CoreSurfaceOptions {
  cwd?: string;
  env?: Record<string, string>;
  runName?: string;
}

interface CoreTerminal {
  address: string;
  name?: string | null;
  state: "live" | "finished";
  labels?: Record<string, string>;
  reported?: boolean;
  status?: { state?: string; kind?: string | null; msg?: string } | null;
}

export type HerdrAgentStatus = "working" | "idle" | "blocked";

export interface RunningSurface {
  surface: string;
  status?: HerdrAgentStatus;
}

function runningSurface(terminal: CoreTerminal): RunningSurface {
  const state = terminal.reported ? terminal.status?.state : undefined;
  const status = state === "working" || state === "idle" || state === "blocked" ? state : undefined;
  return { surface: terminal.name || terminal.address, ...(status ? { status } : {}) };
}

export type ReplaceTurnFailure =
  | "unsupported" | "not_live" | "blocked" | "exited" | "uncertain" | "send_refused" | "send_uncertain";

export class ReplaceTurnError extends Error {
  code: ReplaceTurnFailure;
  stopKeyPressed: boolean;
  constructor(code: ReplaceTurnFailure, message: string, stopKeyPressed: boolean) {
    super(message);
    this.code = code;
    this.stopKeyPressed = stopKeyPressed;
  }
}

export interface ReplaceTurnResult {
  statusBefore: string;
  interrupt?: { key: string; outcome: string; statusAfter: string };
  statusAtSend: string | null;
}

const SEND_REFUSED = new Set(["not_found", "finished", "blocked", "status_mismatch", "invalid_params"]);
const INTERRUPT_REFUSED = new Set(["not_found", "finished", "invalid_params"]);

export interface CoreCommands {
  sync(args: string[]): string;
  async(args: string[]): Promise<string>;
}

const commands: CoreCommands = {
  sync: (args) => execFileSync(process.env.HC_BIN_PATH?.trim() || "hc", args, executionOptions),
  async: async (args) => (await execFileAsync(process.env.HC_BIN_PATH?.trim() || "hc", args, executionOptions)).stdout,
};

function coreError(error: any): Error & { kind?: string } {
  let detail = String(error?.stderr || error?.stdout || error?.message || error).trim();
  let kind: string | undefined = error?.kind;
  try {
    const parsed = JSON.parse(detail).error;
    if (parsed) { detail = parsed.message || detail; kind = parsed.kind; }
  } catch {}
  return Object.assign(new Error(`hc: ${detail}`), { kind });
}

function json<T>(text: string): T {
  const result = JSON.parse(text.trim());
  if (result?.error) throw coreError({ stderr: text });
  return result as T;
}

export function isHerdrCoreEnvironment(): boolean {
  return !!process.env.HC_TERMINAL_ID;
}

export class HerdrCoreBackend {
  private pending = new Map<string, CoreSurfaceOptions>();
  private launchDirs = new Map<string, string>();

  private cli: CoreCommands;

  constructor(cli: CoreCommands = commands) { this.cli = cli; }

  isAvailable(): boolean {
    if (!isHerdrCoreEnvironment()) return false;
    try { this.cli.sync(["--version"]); return true; } catch { return false; }
  }

  createSurface(name: string, options: CoreSurfaceOptions = {}): { surface: string } {
    const slug = name.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").slice(0, 18) || "agent";
    const surface = options.runName ?? `${slug}-${randomUUID().slice(0, 8)}`;
    if (!/^[a-z0-9_-]{1,32}$/.test(surface)) throw new Error("Invalid hc subagent terminal name");
    if (this.pending.has(surface)) throw new Error(`Terminal ${surface} is already reserved`);
    this.pending.set(surface, options);
    return { surface };
  }

  async startAgent(name: string, kind: "pi" | "claude", surface: string, args: string[], prompts: string[] = []): Promise<void> {
    const command = kind === "pi" ? [process.execPath, piCliEntryPoint()] : ["claude"];
    await this.startProgram(surface, [...command, ...args, ...(prompts.length ? ["--", ...prompts.filter(Boolean)] : [])], name,
      kind === "pi" ? command[1] : undefined, kind === "claude" ? prompts.filter(Boolean) : undefined);
  }

  async startProgram(surface: string, argv: string[], identity = surface, moduleEntryPoint?: string, claudePrompts?: string[]): Promise<void> {
    const options = this.pending.get(surface);
    if (!options) throw new Error(`No reserved hc terminal ${surface}`);
    const directory = mkdtempSync(join(tmpdir(), "pi-hc-"));
    this.launchDirs.set(surface, directory);
    const descriptor = join(directory, "launch.json");
    if (claudePrompts?.length && claudePrompts.join("\n\n").length > 8_000) {
      const taskFile = join(directory, "task.md");
      writeFileSync(taskFile, claudePrompts.join("\n\n"), { mode: 0o600 });
      argv = [...argv.slice(0, -(claudePrompts.length + 1)), "--", `Read ${JSON.stringify(taskFile)} and carry out the assignment in that file.`];
    }
    writeFileSync(descriptor, JSON.stringify({ argv, env: options.env ?? {}, moduleEntryPoint }), { mode: 0o600 });
    const args = ["run", "--bg", "--json", "--no-notify", "--outlive-parent", "--name", surface];
    if (process.env.HC_TERMINAL_ID) args.push("--parent", process.env.HC_TERMINAL_ID);
    args.push("--label", `pi.subagent=${identity}`);
    const session = options.env?.PI_SUBAGENT_SESSION;
    if (session) args.push("--label", `pi.session=${session}`);
    if (options.cwd) args.push("--cwd", options.cwd);
    args.push("--", process.execPath, runner, descriptor);
    this.pending.delete(surface);
    try {
      const terminal = json<CoreTerminal>(await this.cli.async(args));
      if (typeof terminal.address !== "string" || terminal.name !== surface) {
        throw new Error("hc run returned no matching terminal identity");
      }
    } catch (error) { throw coreError(error); }
  }

  prompt(target: string, prompt: string): void {
    try { json(this.cli.sync(["send", "--json", target, prompt])); }
    catch (error) { throw coreError(error); }
  }

  async replaceTurn(target: string, prompt: string, timeoutSeconds = 10): Promise<ReplaceTurnResult> {
    let stopKeyPressed = false;
    const fail = (code: ReplaceTurnFailure, message: string): never => {
      throw new ReplaceTurnError(code, message, stopKeyPressed);
    };
    const observe = async (): Promise<CoreTerminal & { status: { state: string } }> => {
      let terminal: CoreTerminal | null;
      try { terminal = await this.get(target); }
      catch (error: any) { return fail("uncertain", `Could not read hc status for ${target}: ${error?.message ?? String(error)}`); }
      if (!terminal || terminal.state !== "live") return fail("not_live", `hc terminal ${target} is no longer live.`);
      if (terminal.labels?.["pi.subagent"] !== target) return fail("uncertain", `Cannot confirm hc run identity ${target}.`);
      const state = terminal.status?.state;
      if (!terminal.reported || typeof state !== "string") {
        return fail("unsupported", `hc terminal ${target} does not report its status, so an interrupt's effect cannot be confirmed.`);
      }
      if (state === "blocked") {
        const kind = terminal.status?.kind ? ` (${terminal.status.kind})` : "";
        return fail("blocked", `The child is blocked on a dialog${kind}; a person must resolve it in its pane. Nothing was typed into the dialog.`);
      }
      return terminal as CoreTerminal & { status: { state: string } };
    };

    const before = await observe();
    let current = before;
    let interrupt: ReplaceTurnResult["interrupt"];
    if (before.status.state === "working") {
      let reply: { key?: string; outcome?: string };
      try {
        stopKeyPressed = true;
        reply = json(await this.cli.async(["interrupt", before.address, "--json", "--timeout", String(timeoutSeconds)]));
      } catch (error) {
        const parsed = coreError(error);
        if (parsed.kind && INTERRUPT_REFUSED.has(parsed.kind)) stopKeyPressed = false;
        return fail("uncertain", `hc interrupt failed (${parsed.message}).`);
      }
      if (reply.outcome === "exited") return fail("exited", "The child exited after the stop key.");
      if (reply.outcome !== "stopped") {
        return fail("uncertain", `hc reported interrupt outcome "${reply.outcome ?? "missing"}", not a confirmed stop.`);
      }
      current = await observe();
      interrupt = { key: String(reply.key ?? ""), outcome: reply.outcome, statusAfter: current.status.state };
    }
    if (current.status.state !== "idle") {
      return fail("uncertain", `hc reports status "${current.status.state}"; replacement requires idle so submission can be guarded with --if idle. Nothing new was sent.`);
    }

    const args = ["send", "--json", "--if", "idle", current.address, prompt];
    let sent: { status?: string | null };
    try {
      sent = json(await this.cli.async(args));
    } catch (error) {
      const parsed = coreError(error);
      return parsed.kind && SEND_REFUSED.has(parsed.kind)
        ? fail("send_refused", `hc refused to type the replacement (${parsed.kind}): ${parsed.message}`)
        : fail("send_uncertain", `hc send failed (${parsed.message}); the replacement may or may not have arrived.`);
    }
    if (sent.status !== "idle") {
      return fail("send_uncertain", `hc did not confirm idle at submission (reported "${sent.status ?? "missing"}"); the replacement may or may not have arrived.`);
    }
    return { statusBefore: before.status.state, ...(interrupt ? { interrupt } : {}), statusAtSend: sent.status };
  }

  read(surface: string, lines: number): string {
    try { return this.cli.sync(["read", surface, "--lines", String(Math.max(1, lines))]); }
    catch (error) { throw coreError(error); }
  }

  async readAsync(surface: string, lines: number): Promise<string> {
    try { return await this.cli.async(["read", surface, "--lines", String(Math.max(1, lines))]); }
    catch (error) { throw coreError(error); }
  }

  private parseTerminal(stdout: string): CoreTerminal {
    const terminal = json<CoreTerminal>(stdout);
    if (typeof terminal.address !== "string" || !["live", "finished"].includes(terminal.state)) {
      throw new Error("hc get returned an invalid terminal");
    }
    return terminal;
  }

  private getSync(target: string): CoreTerminal | null {
    try { return this.parseTerminal(this.cli.sync(["get", target, "--json"])); }
    catch (error) {
      const parsed = coreError(error);
      if (parsed.kind === "not_found") return null;
      throw parsed;
    }
  }

  private async get(target: string): Promise<CoreTerminal | null> {
    try { return this.parseTerminal(await this.cli.async(["get", target, "--json"])); }
    catch (error) {
      const parsed = coreError(error);
      if (parsed.kind === "not_found") return null;
      throw parsed;
    }
  }

  async runningSurfaces(): Promise<Set<string>> {
    const response = json<{ terminals: CoreTerminal[] }>(await this.cli.async(["ls", "--json"]));
    if (!Array.isArray(response.terminals)) throw new Error("hc ls returned no terminals array");
    return new Set(response.terminals.filter((t) => t.state === "live").map((t) => t.name || t.address));
  }

  async getRunningSurface(target: string, fallback?: { surface: string; sessionFile: string }): Promise<RunningSurface | null> {
    const terminal = await this.get(target);
    if (terminal?.state === "live") {
      if (terminal.labels?.["pi.subagent"] !== target) throw new Error(`Cannot confirm hc run identity ${target}`);
      if (fallback && terminal.labels?.["pi.session"] &&
          canonicalSessionPath(terminal.labels["pi.session"]) !== canonicalSessionPath(fallback.sessionFile)) {
        throw new Error(`hc transcript identity mismatch for ${target}`);
      }
      return runningSurface(terminal);
    }
    if (fallback) {
      if (!/^[a-z0-9_-]{1,32}$/.test(fallback.surface)) {
        throw new Error("Cannot reconcile a legacy Herdr pane through hc");
      }
      const response = json<{ terminals: CoreTerminal[] }>(await this.cli.async([
        "ls", "--json", "--label", `pi.session=${fallback.sessionFile}`,
      ]));
      if (!Array.isArray(response.terminals)) throw new Error("hc ls returned no terminals array");
      for (const item of response.terminals) {
        const live = await this.get(item.address);
        if (live?.state !== "live") continue;
        const session = live.labels?.["pi.session"];
        if (session && canonicalSessionPath(session) === canonicalSessionPath(fallback.sessionFile)) {
          return runningSurface(live);
        }
      }
      if ((await this.get(fallback.surface))?.state === "live") {
        throw new Error("Saved hc terminal still has an unconfirmed run identity");
      }
    }
    return null;
  }

  close(surface: string): void {
    if (this.pending.delete(surface)) return;
    const terminal = this.getSync(surface);
    if (terminal) {
      if (!terminal.labels?.["pi.subagent"]) throw new Error(`Refusing to close unowned hc terminal ${surface}`);
      if (terminal.state === "live") json(this.cli.sync(["kill", terminal.address, "--json"]));
      json(this.cli.sync(["rm", terminal.address, "--json"]));
    }
    const directory = this.launchDirs.get(surface);
    if (directory) rmSync(directory, { recursive: true, force: true });
    this.launchDirs.delete(surface);
  }
}

export const herdrCore = new HerdrCoreBackend();
