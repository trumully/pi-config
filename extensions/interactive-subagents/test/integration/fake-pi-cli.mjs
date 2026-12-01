/**
 * Deterministic stand-in for Pi's CLI, loaded by herdr-core-launcher.mjs in a
 * real hc terminal. It calls no model and reads no credentials: it records the
 * task, waits for one steering line on its terminal, answers with both, marks
 * its activity done through the production recorder, and exits.
 */
import { appendFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createSubagentActivityRecorder } from "../../pi-extension/subagents/activity.ts";

const args = process.argv.slice(2);
const sessionFile = args[args.indexOf("--session") + 1];
const task = args.slice(args.indexOf("--") + 1).join("\n");
const recorder = createSubagentActivityRecorder({
  runningChildId: process.env.PI_SUBAGENT_ID,
  activityFile: process.env.PI_SUBAGENT_ACTIVITY_FILE,
});

let parentId = randomUUID();
const now = () => new Date().toISOString();
writeFileSync(sessionFile, JSON.stringify({ type: "session", version: 3, id: parentId, timestamp: now(), cwd: process.cwd() }) + "\n");
function append(role, text) {
  const id = randomUUID();
  appendFileSync(sessionFile, JSON.stringify({
    type: "message", id, parentId, timestamp: now(),
    message: { role, content: [{ type: "text", text }], timestamp: Date.now() },
  }) + "\n");
  parentId = id;
}

recorder.sessionStart();
recorder.agentStart();
append("user", task);
recorder.agentEndWaiting();

let steer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  steer += chunk;
  if (!/[\r\n]/.test(steer)) return;
  recorder.input();
  recorder.agentStart();
  append("user", steer.trim());
  const marker = task.match(/HC_E2E_TASK_[a-z0-9]+/)?.[0] ?? "missing-task-marker";
  append("assistant", `HC_E2E_RESULT task=${marker} steer=${steer.trim()} name=${process.env.PI_SUBAGENT_NAME}`);
  recorder.agentEndDone();
  process.exit(0);
});
// OSC 7501 lets hc report this terminal as idle, the state `hc wait` observes.
process.stdout.write("\x1b]7501;state=idle:app=pi-test\x07");
