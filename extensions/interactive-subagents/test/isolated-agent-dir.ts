import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EXAMPLE_CONFIG_PATH, SUBAGENT_CONFIG_FILE_ENV, USER_CONFIG_FILE } from "../pi-extension/subagents/config.ts";

const agentDir = mkdtempSync(join(tmpdir(), "pi-subagents-test-agent-"));
copyFileSync(EXAMPLE_CONFIG_PATH, join(agentDir, USER_CONFIG_FILE));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env[SUBAGENT_CONFIG_FILE_ENV];
process.on("exit", () => rmSync(agentDir, { recursive: true, force: true }));
