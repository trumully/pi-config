/** Opt-in live hc checks. No prompts are sent to Pi/Claude and no models are called. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HerdrCoreBackend, herdrCore } from "../../pi-extension/subagents/herdr-core.ts";

const core = new HerdrCoreBackend();
const execAsync = promisify(execFile);
const hc = process.env.HC_BIN_PATH?.trim() || "hc";
const options = { encoding: "utf8" as const, timeout: 20_000, windowsHide: true };
async function wait(surface: string) {
  return JSON.parse((await execAsync(hc, ["wait", surface, "--timeout", "15", "--json"], options)).stdout);
}
function get(surface: string) {
  return JSON.parse(execFileSync(hc, ["get", surface, "--json"], options));
}

/**
 * Records what the extension registers and sends, standing in for Pi's
 * runtime. Delivered messages are persisted and acknowledged the way Pi's
 * transcript does it. No parent UI, model, or agent loop is involved.
 */
function captureExtensionApi() {
  const handlers = new Map<string, Function[]>();
  const tools = new Map<string, any>();
  const entries: any[] = [];
  const delivered: Array<{ message: any; options: any }> = [];
  const emit = (event: string, payload: unknown, ctx: unknown) => {
    for (const handler of handlers.get(event) ?? []) handler(payload, ctx);
  };
  const api = {
    on(event: string, handler: Function) { handlers.set(event, [...(handlers.get(event) ?? []), handler]); },
    registerTool(tool: any) { tools.set(tool.name, tool); },
    registerCommand() {},
    registerMessageRenderer() {},
    registerShortcut() {},
    sendUserMessage(text: string) { throw new Error(`unexpected user message: ${text}`); },
    sendMessage(message: any, sendOptions: any) {
      delivered.push({ message, options: sendOptions });
      emit("message_end", { message: { role: "custom", ...message } }, undefined);
      entries.push({ type: "custom_message", ...message });
    },
    getAllTools() { return []; },
  };
  return { api: api as any, emit, tools, entries, delivered };
}

describe("herdr-app live terminals", { skip: !core.isAvailable(), timeout: 60_000 }, () => {
  it("preserves child environment, argv, parent identity, steering, reads and cleanup", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-hc-live-"));
    const output = join(directory, "result.json");
    const literal = 'literal 日本語 $HOME & "quoted"';
    const { surface } = core.createSurface("live-probe", { cwd: directory, env: { PI_HC_TEST: literal, PI_SUBAGENT_SESSION: output } });
    let originalFocus: string | undefined;
    try { originalFocus = JSON.parse(execFileSync("herdr-app", ["status"], options)).focused_pane; } catch {}
    try {
      await core.startProgram(surface, [process.execPath, "-e", `
        const fs = require("node:fs");
        fs.writeFileSync(process.argv[1], JSON.stringify({cwd:process.cwd(),value:process.env.PI_HC_TEST,args:process.argv.slice(2)}));
        process.stdin.on("data", (data) => {
          console.log("STEER_RECEIVED " + data.toString());
          process.exit(0);
        });
        process.stdout.write('\\x1b]7501;state=idle:app=pi-test\\x07');
      `, output, literal]);
      const ready = await wait(surface);
      assert.equal(ready.status, "idle");
      assert.equal(get(surface).parent, process.env.HC_TERMINAL_ID);
      assert.deepEqual(await core.getRunningSurface(surface, { surface, sessionFile: output }), { surface });
      const result = JSON.parse(readFileSync(output, "utf8"));
      assert.equal(result.value, literal);
      assert.deepEqual(result.args, [literal]);
      assert.equal(result.cwd.replace(/\\/g, "/").toLowerCase(), directory.replace(/\\/g, "/").toLowerCase());
      core.prompt(surface, "test-steer");
      const ended = await wait(surface);
      assert.equal(ended.exit_code, 0);
      assert.match(await core.readAsync(surface, 50), /STEER_RECEIVED/);
      assert.equal(await core.getRunningSurface(surface), null);
      if (originalFocus) {
        assert.equal(JSON.parse(execFileSync("herdr-app", ["status"], options)).focused_pane, originalFocus);
      }
    } finally {
      core.close(surface);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("runs subagent and subagent_message through a real hc child to one parent result", async () => {
    const directory = mkdtempSync(join(tmpdir(), "pi-hc-e2e-"));
    const savedArgv1 = process.argv[1];
    const isolatedEnv = /^(PI_SUBAGENT_|PI_CLAUDE_|PI_CODING_AGENT_DIR$)/;
    const savedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => isolatedEnv.test(key)));
    let extension: ReturnType<typeof captureExtensionApi> | undefined;
    let surface: string | undefined;
    try {
      // A parent running inside another subagent would otherwise share its capacity and allowlist.
      for (const key of Object.keys(savedEnv)) delete process.env[key];
      await import("../isolated-agent-dir.ts");
      const subagents = await import("../../pi-extension/subagents/index.ts");
      const { readNameRegistry } = await import("../../pi-extension/subagents/session.ts");

      const agentDir = process.env.PI_CODING_AGENT_DIR!;
      mkdirSync(join(agentDir, "agents"), { recursive: true });
      const profile = `hc-e2e-${randomUUID().slice(0, 8)}`;
      writeFileSync(join(agentDir, "agents", `${profile}.md`), `---\nname: ${profile}\ntools: read\nauto-exit: true\n---\nProbe.\n`);
      // herdr-core resolves Pi's CLI from the running entry point's package.
      const fakePi = join(directory, "fake-pi");
      mkdirSync(fakePi);
      writeFileSync(join(fakePi, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", type: "module" }));
      writeFileSync(join(fakePi, "cli.mjs"), `import ${JSON.stringify(new URL("./fake-pi-cli.mjs", import.meta.url).href)};\n`);
      process.argv[1] = join(fakePi, "cli.mjs");

      extension = captureExtensionApi();
      subagents.default(extension.api);
      const sessionDir = join(directory, "sessions");
      mkdirSync(sessionDir);
      const parentSessionId = `hc-e2e-parent-${randomUUID().slice(0, 8)}`;
      const ctx = {
        cwd: directory,
        hasUI: false,
        isIdle: () => true,
        sessionManager: {
          getSessionDir: () => sessionDir,
          getSessionId: () => parentSessionId,
          getSessionFile: () => join(sessionDir, `${parentSessionId}.jsonl`),
          getEntries: () => extension!.entries,
        },
      };
      extension.emit("session_start", {}, ctx);
      const artifactDir = join(sessionDir, "artifacts", parentSessionId);

      const name = `probe-${randomUUID().slice(0, 6)}`;
      const taskMarker = `HC_E2E_TASK_${randomUUID().replace(/-/g, "").slice(0, 10)}`;
      const started = await extension.tools.get("subagent").execute("call-1", { agent: profile, name, task: `Echo ${taskMarker}.` }, undefined, undefined, ctx);
      assert.equal(started.details.status, "started", started.content[0].text);
      const record = readNameRegistry(artifactDir)[name];
      surface = record.runMetadata!.herdrAgentName;
      assert.equal(record.running, true);

      const ready = await wait(surface);
      assert.equal(ready.status, "idle", JSON.stringify(ready));
      const live = get(surface);
      assert.equal(live.parent, process.env.HC_TERMINAL_ID);
      assert.equal(live.labels["pi.subagent"], surface);
      assert.equal(live.labels["pi.session"], record.sessionFile);

      const steered = await extension.tools.get("subagent_message").execute("call-2", { name, message: "HC_E2E_STEER" }, undefined, undefined, ctx);
      assert.equal(steered.details.status, "steered", steered.content[0].text);

      const deadline = Date.now() + 30_000;
      while (extension.delivered.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
      // One more watcher poll interval would expose a duplicate delivery.
      await new Promise((r) => setTimeout(r, 2_500));
      assert.equal(extension.delivered.length, 1, JSON.stringify(extension.delivered));
      const [{ message, options: sendOptions }] = extension.delivered;
      assert.equal(message.customType, "subagent_result");
      assert.deepEqual(sendOptions, { triggerTurn: true, deliverAs: "steer" });
      // hc wraps sent text in an <hc from="..."> envelope.
      assert.match(message.content, new RegExp(`HC_E2E_RESULT task=${taskMarker} steer=.*HC_E2E_STEER.* name=${name}$`));
      assert.equal(message.details.exitCode, 0);
      assert.equal(message.details.terminationConfirmed, true);

      assert.throws(() => execFileSync(hc, ["get", surface!, "--json"], { ...options, stdio: "pipe" }),
        (error: any) => /not_found/.test(String(error.stderr)), "the parent removed its finished hc terminal");
      surface = undefined;
      const finished = readNameRegistry(artifactDir)[name];
      assert.equal(finished.running, false);
      assert.equal(finished.runMetadata?.state, "finished");
      assert.equal([...subagents.__test__.runningSubagents.values()].some((run: any) => run.name === name), false);
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(readdirSync(join(artifactDir, "subagent-mailbox")), [], "the persisted result was acknowledged");
    } finally {
      extension?.emit("session_shutdown", {}, {});
      if (surface) try { herdrCore.close(surface); } catch {}
      process.argv[1] = savedArgv1;
      for (const key of Object.keys(process.env)) if (isolatedEnv.test(key)) delete process.env[key];
      Object.assign(process.env, savedEnv);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  for (const kind of ["pi", "claude"] as const) {
    it(`starts the real ${kind} CLI without making a model call`, async (t) => {
      if (kind === "claude") {
        try { execFileSync("claude", ["--version"], options); } catch { t.skip("Claude CLI not installed"); return; }
      }
      const { surface } = core.createSurface(`${kind}-version`);
      try {
        await core.startAgent(surface, kind, surface, ["--version"]);
        const result = await wait(surface);
        assert.equal(result.exit_code, 0);
        assert.match(core.read(surface, 20), /\d+\.\d+/);
      } finally { core.close(surface); }
    });
  }
});
