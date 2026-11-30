import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import gitReadonly from "../../git-readonly/index.ts";
import { loadTool, recordingTheme, render, text } from "./harness.ts";

const tool = loadTool(gitReadonly);
const details = (overrides: Record<string, unknown> = {}) => ({
  operation: "diff", repo: "/work/repo", commits: [], status: "success", exitCode: 0, truncated: false, durationMs: 800, ...overrides,
});
const stat = " src/a.ts | 4 ++--\n src/b.ts | 2 +-\n 2 files changed, 3 insertions(+), 3 deletions(-)";

describe("git_readonly collapsed result", () => {
  it("summarizes the operation, its refs and format, and the first path", () => {
    const theme = recordingTheme();
    const lines = render(tool, {
      args: { operation: "diff", base: "main", target: "HEAD", format: "stat", paths: ["src/a.ts", "src/b.ts", "src/c.ts"] },
      result: { content: text(stat), details: details() },
      durationMs: 800,
    }, 100, theme);
    assert.deepEqual(lines, ["git_readonly ✓ diff main..HEAD stat -- src/a.ts +2 more · 3 lines · 0.8s"]);
    assert.ok(theme.calls.some((call) => call.method === "bold" && call.text === "git_readonly"), "title not bold");
    assert.ok(theme.calls.some((call) => call.color === "toolTitle"), "title not styled through the theme");
  });

  it("describes each operation in its own terms", () => {
    const row = (args: Record<string, unknown>) =>
      render(tool, { args, result: { content: text("x"), details: details() }, durationMs: 800 })[0];
    assert.equal(row({ operation: "status" }), "git_readonly ✓ status · 1 line · 0.8s");
    assert.equal(row({ operation: "status", repo: "../other" }), "git_readonly ✓ status in ../other · 1 line · 0.8s");
    assert.equal(row({ operation: "diff", staged: true }), "git_readonly ✓ diff --staged · 1 line · 0.8s");
    assert.equal(row({ operation: "show", ref: "v1.2.0", format: "names" }), "git_readonly ✓ show v1.2.0 names · 1 line · 0.8s");
    assert.equal(row({ operation: "log", ref: "main", limit: 20, offset: 40 }), "git_readonly ✓ log main limit 20 offset 40 · 1 line · 0.8s");
  });

  it("shows only the operation while arguments stream", () => {
    assert.deepEqual(render(tool, { args: {}, argsComplete: false }), ["git_readonly"]);
    assert.deepEqual(render(tool, { args: { operation: "log" }, argsComplete: false }), ["git_readonly log"]);
  });
});

describe("git_readonly expanded result", () => {
  it("lists every argument and every returned line", () => {
    const lines = render(tool, {
      args: { operation: "diff", base: "main", target: "HEAD", format: "stat", paths: ["src/a.ts", "src/b.ts", "docs/read me.md"], repo: "../other" },
      result: { content: text(stat), details: details() },
      durationMs: 800,
      expanded: true,
    }, 120);
    assert.deepEqual(lines, [
      "git_readonly diff main..HEAD stat in ../other -- src/a.ts src/b.ts 'docs/read me.md'",
      "✓ 3 lines · 0.8s",
      " src/a.ts | 4 ++--",
      " src/b.ts | 2 +-",
      " 2 files changed, 3 insertions(+), 3 deletions(-)",
    ]);
  });
});

describe("git_readonly failures", () => {
  const failed = {
    content: text("Git failed (128).\nfatal: ambiguous argument 'nope': unknown revision\n"),
    details: details({ operation: "show", status: "command_failed", exitCode: 128, durationMs: 50 }),
  };

  it("collapses to the exit header and Git's message", () => {
    const lines = render(tool, { args: { operation: "show", ref: "nope" }, result: failed, isError: true, durationMs: 50 }, 120);
    assert.deepEqual(lines, ["git_readonly ✗ show nope — Git failed (128). fatal: ambiguous argument 'nope': unknown revision · 0.1s"]);
  });

  it("expands to the status, exit code, and full error output", () => {
    const lines = render(tool, { args: { operation: "show", ref: "nope" }, result: failed, isError: true, durationMs: 50, expanded: true }, 120);
    assert.deepEqual(lines, [
      "git_readonly show nope",
      "✗ failed · exit 128 · 0.1s",
      "Git failed (128).",
      "fatal: ambiguous argument 'nope': unknown revision",
    ]);
  });

  it("shows a timeout as timed out", () => {
    const result = { content: text("Git timed out after 30 seconds."), details: details({ operation: "log", status: "timeout", exitCode: null, durationMs: 30000 }) };
    const expanded = render(tool, { args: { operation: "log" }, result, isError: true, durationMs: 30000, expanded: true });
    assert.equal(expanded[1], "✗ timed out · 30.0s");
  });

  it("shows the validation message when execute rejects the input", async () => {
    const args = { operation: "status", ref: "HEAD" };
    const error: Error = await tool.execute("call-1", args, undefined, undefined, { cwd: process.cwd() })
      .then(() => assert.fail("execute accepted ref for status"), (e: Error) => e);
    const [line] = render(tool, { args, result: { content: text(error.message), details: {} }, isError: true }, 120);
    assert.equal(line, `git_readonly ✗ status — ${error.message}`);
  });
});

describe("git_readonly truncation", () => {
  it("flags truncated output and keeps the notice out of the line count", () => {
    const notice = "[Output truncated by git_readonly. Narrow paths or use format: stat/names; paginate log with limit/offset.]";
    const body = Array.from({ length: 500 }, (_, i) => `+line ${i}`).join("\n");
    const lines = render(tool, {
      args: { operation: "diff" },
      result: { content: text(`${body}\n${notice}`), details: details({ truncated: true, durationMs: 1500 }) },
      durationMs: 1500,
    });
    assert.deepEqual(lines, ["git_readonly ✓ diff · 500 lines · truncated · 1.5s"]);
  });
});

describe("git_readonly line count property", () => {
  const SEED = 0x5eed_2026;
  const CASES = 300;
  const NOTICE = "[Output truncated by git_readonly. Narrow paths or use format: stat/names; paginate log with limit/offset.]";

  function mulberry32(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // Content lines never start with "[", so none can pass for the truncation notice.
  function generate(random: () => number) {
    const pick = <T>(items: readonly T[]) => items[Math.floor(random() * items.length)];
    const word = () => Array.from({ length: 1 + Math.floor(random() * 12) }, () => pick("abcxyz0189./_-")).join("");
    const content = () => `${pick(["", " ", "  ", "+", "-", "@@ ", "    "])}${word()}${random() < 0.5 ? ` ${word()}` : ""}${pick(["", "", " ", "   "])}`;
    const blank = () => pick(["", " ", "   ", "\t", " \t "]);
    const count = random() < 0.1 ? 450 + Math.floor(random() * 51) : 1 + Math.floor(random() * 40);
    const truncated = random() < 0.3;
    const finalNewline = !truncated && random() < 0.5;
    const lines = Array.from({ length: count }, (_, i) => (
      i > 0 && (i < count - 1 || truncated || finalNewline) && random() < 0.35 ? blank() : content()
    ));
    const output = `${lines.join("\n")}${finalNewline ? "\n" : ""}${truncated ? `\n${NOTICE}` : ""}`;
    return { lines, truncated, output };
  }

  it(`counts and expands every returned line for ${CASES} generated outputs (seed ${SEED})`, () => {
    const random = mulberry32(SEED);
    let blankCases = 0;
    let truncatedCases = 0;
    let clippedAfterEmptyLine = 0;
    for (let i = 0; i < CASES; i++) {
      const { lines, truncated, output } = generate(random);
      if (lines.some((line) => line.trim() === "")) blankCases++;
      if (truncated) {
        truncatedCases++;
        if (lines.at(-1) === "") clippedAfterEmptyLine++;
      }
      const result = { content: text(output), details: details({ truncated }) };
      const stat = `${lines.length} ${lines.length === 1 ? "line" : "lines"}${truncated ? " · truncated" : ""} · 0.8s`;
      const where = `seed ${SEED} case ${i}: ${JSON.stringify(output.length > 400 ? `${output.slice(0, 400)}…` : output)}`;

      assert.deepEqual(render(tool, { args: { operation: "diff" }, result, durationMs: 800 }),
        [`git_readonly ✓ diff · ${stat}`], `collapsed, ${where}`);
      assert.deepEqual(render(tool, { args: { operation: "diff" }, result, durationMs: 800, expanded: true }, 200),
        ["git_readonly diff", `✓ ${stat}`, ...lines.map((line) => line.trimEnd()), ...(truncated ? [NOTICE] : [])], `expanded, ${where}`);
    }
    assert.ok(blankCases > CASES / 2 && truncatedCases > CASES / 5, `generator coverage: ${blankCases} blank, ${truncatedCases} truncated`);
    assert.ok(clippedAfterEmptyLine > 0, "generator must exercise truncation immediately after an empty line");
  });

  it("keeps an exact patch row with whitespace-only context", () => {
    const patch = ["diff --git a/src/a.ts b/src/a.ts", "@@ -1,3 +1,3 @@", " function a() {", " ", "-}", "+};", "  "];
    const result = { content: text(`${patch.join("\n")}\n`), details: details() };
    assert.deepEqual(render(tool, { args: { operation: "diff" }, result, durationMs: 800 }), ["git_readonly ✓ diff · 7 lines · 0.8s"]);
    assert.deepEqual(render(tool, { args: { operation: "diff" }, result, durationMs: 800, expanded: true }).slice(1),
      ["✓ 7 lines · 0.8s", "diff --git a/src/a.ts b/src/a.ts", "@@ -1,3 +1,3 @@", " function a() {", "", "-}", "+};", ""]);
  });

  it("reports empty output as no output", () => {
    const result = { content: text("(no output)"), details: details() };
    assert.deepEqual(render(tool, { args: { operation: "status" }, result, durationMs: 800 }), ["git_readonly ✓ status · no output · 0.8s"]);
    assert.deepEqual(render(tool, { args: { operation: "status" }, result, durationMs: 800, expanded: true }).slice(1),
      ["✓ no output · 0.8s", "(no output)"]);
  });
});

describe("git_readonly against a real repository", () => {
  const version = (() => {
    try { return execFileSync("git", ["--version"], { encoding: "utf8" }); } catch { return ""; }
  })();
  const [major = 0, minor = 0] = (version.match(/(\d+)\.(\d+)/) ?? []).slice(1).map(Number);
  const skip = major > 2 || (major === 2 && minor >= 45) ? false : `needs Git 2.45+, found ${version.trim() || "none"}`;
  let repo = "";

  before(() => {
    if (skip) return;
    repo = mkdtempSync(join(tmpdir(), "git-readonly-ui-"));
    const git = (...args: string[]) => execFileSync("git", [
      "-c", "init.defaultBranch=main", "-c", `core.hooksPath=${process.platform === "win32" ? "NUL" : "/dev/null"}`,
      "-c", "commit.gpgsign=false", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", ...args,
    ], { cwd: repo, stdio: "ignore" });
    git("init", "-q");
    for (const [key, value] of [["core.autocrlf", "false"], ["diff.noprefix", "false"], ["diff.mnemonicPrefix", "false"]]) git("config", key, value);
    writeFileSync(join(repo, "notes.txt"), "alpha\n\n  \nbeta\ngamma\n");
    git("add", "notes.txt");
    git("commit", "-q", "-m", "Add notes");
    writeFileSync(join(repo, "notes.txt"), "alpha\n\n  \nbeta changed\ngamma\n\ndelta\n");
  });

  after(() => { if (repo) rmSync(repo, { recursive: true, force: true }); });

  it("counts and expands a working-tree diff with blank and whitespace-only context", { skip }, async () => {
    const args = { operation: "diff" };
    const result = await tool.execute("call-1", args, undefined, undefined, { cwd: repo });
    assert.equal(result.details.status, "success", result.content[0].text);
    const index = result.content[0].text.split("\n")[1];
    assert.match(index, /^index [0-9a-f]+\.\.[0-9a-f]+ 100644$/);
    const expected = [
      "diff --git a/notes.txt b/notes.txt", index, "--- a/notes.txt", "+++ b/notes.txt",
      "@@ -1,5 +1,7 @@", " alpha", " ", "   ", "-beta", "+beta changed", " gamma", "+", "+delta",
    ];
    assert.equal(result.content[0].text, `${expected.join("\n")}\n`);
    assert.deepEqual(render(tool, { args, result, durationMs: 800 }), ["git_readonly ✓ diff · 13 lines · 0.8s"]);
    assert.deepEqual(render(tool, { args, result, durationMs: 800, expanded: true }).slice(1),
      ["✓ 13 lines · 0.8s", ...expected.map((line) => line.trimEnd())]);
  });
});

describe("git_readonly cancellation", () => {
  const abort = (message: string, extra: Record<string, unknown> = {}) =>
    ({ args: { operation: "log" }, result: { content: text(message), details: extra }, isError: true });

  for (const message of ["Operation aborted", "Aborted after 1 retry attempt", "Aborted after 3 retry attempts"]) {
    it(`treats Pi's "${message}" without details as cancelled`, () => {
      const theme = recordingTheme();
      assert.deepEqual(render(tool, abort(message), 100, theme), [`git_readonly ⊘ log — ${message}`]);
      assert.deepEqual(render(tool, { ...abort(message), expanded: true }, 100, theme).slice(1), ["⊘ cancelled", message]);
      assert.ok(!theme.calls.some((call) => call.color === "error"), "cancellation styled as an error");
    });
  }

  it("keeps an explicit failure status over an abort-like message", () => {
    const lines = render(tool, { ...abort("Aborted after 3 retry attempts", details({ status: "command_failed", exitCode: 1, durationMs: undefined })), expanded: true });
    assert.equal(lines[1], "✗ failed · exit 1");
  });

  it("keeps ordinary errors without details as errors", () => {
    const theme = recordingTheme();
    assert.deepEqual(render(tool, abort("Request failed: socket hang up"), 100, theme), ["git_readonly ✗ log — Request failed: socket hang up"]);
    assert.ok(theme.calls.some((call) => call.color === "error"));
  });
});
