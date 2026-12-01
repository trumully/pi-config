import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const USER_CONFIG_FILE = "subagents.json";
const PACKAGE_ROOT = join(dirname(fileURLToPath(import.meta.url)), "../..");
export const LEGACY_CONFIG_PATH = join(PACKAGE_ROOT, "config.json");
export const EXAMPLE_CONFIG_PATH = join(PACKAGE_ROOT, "config.json.example");

export const SUBAGENT_CONFIG_FILE_ENV = "PI_SUBAGENT_CONFIG_FILE";

export function subagentConfigCandidates(agentDir?: string): string[] {
  if (agentDir === undefined) {
    const pinned = process.env[SUBAGENT_CONFIG_FILE_ENV];
    if (pinned) return [pinned];
  }
  return [join(agentDir ?? getAgentDir(), USER_CONFIG_FILE), LEGACY_CONFIG_PATH, EXAMPLE_CONFIG_PATH];
}

export interface SubagentConfigFile {
  sourcePath: string;
  config: unknown;
}

export function readSubagentConfig(candidates: readonly string[]): SubagentConfigFile {
  for (const sourcePath of candidates) {
    let raw: string;
    try {
      raw = readFileSync(sourcePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      return { sourcePath, config: JSON.parse(raw) as unknown };
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Invalid JSON in subagent config ${sourcePath}: ${detail}`);
    }
  }
  throw new Error(`Missing subagent config. Expected one of: ${candidates.join(", ")}.`);
}

export function selectedSubagentConfigFile(): string {
  return resolve(readSubagentConfig(subagentConfigCandidates()).sourcePath);
}
