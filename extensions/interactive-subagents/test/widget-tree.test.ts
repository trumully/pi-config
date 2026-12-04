import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { displayableProfileIcon, plainWidgetTheme as plainTheme, renderCompactWidgetRows } from "../pi-extension/subagents/widget.ts";

function ansiTheme() {
  const calls: Array<{ method: string; color?: any; text: string }> = [];
  const colors = new Proxy({}, { get: (_target, token) => ({ kind: "rgb", r: 250, g: 250, b: 250, token }) });
  return {
    calls,
    colors,
    fg(color: string, text: string) { calls.push({ method: "fg", color, text }); return `\x1b[38;5;1m${text}\x1b[39m`; },
    bold(text: string) { calls.push({ method: "bold", text }); return `\x1b[1m${text}\x1b[22m`; },
    style(text: string, options: any) { calls.push({ method: "style", color: options, text }); return `\x1b[1;48;5;2m${text}\x1b[0m`; },
  };
}

const knownUsage = { inputTokens: 12345, outputTokens: 6789, cost: 0.123, costEstimated: false, costComplete: true };
const row = (overrides: Record<string, unknown> = {}): any => ({
  profile: "worker", name: "WorkerName", kind: "active", activity: "reading files", elapsed: "01:36",
  usage: knownUsage, ...overrides,
});

function plain(rows: any[], width: number, icons: any = "unicode", theme = ansiTheme()) {
  const lines = renderCompactWidgetRows(rows, width, theme, icons, 0);
  for (const line of lines) assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${JSON.stringify(line)}`);
  return lines.map((line) => stripTerminalSequences(line));
}

describe("profile badge", () => {
  it("puts the progress glyph inside the badge and keeps name and state outside it", () => {
    const theme = ansiTheme();
    const [line] = plain([row()], 100, "unicode", theme);
    assert.match(line, /^ ⠋ worker  WorkerName · reading files +01:36  ↑12k ↓6\.8k  \$0\.1230$/);
    const badge = theme.calls.find((call) => call.method === "style");
    assert.equal(badge?.text, " ⠋ worker ");
  });

  it("shows the profile icon second, and only icons the configured set can draw", () => {
    const nerdIcon = "\u{F06A9}";
    const badgeOf = (icon: string, icons: string) => {
      const theme = ansiTheme();
      plain([row({ profileIcon: icon })], 100, icons, theme);
      return theme.calls.find((call) => call.method === "style")?.text;
    };
    assert.equal(badgeOf(nerdIcon, "nerd"), ` ${String.fromCodePoint(0xF0A9E)} ${nerdIcon} worker `);
    assert.equal(badgeOf(nerdIcon, "unicode"), " ⠋ worker ");
    assert.equal(badgeOf("⚙", "unicode"), " ⠋ ⚙ worker ");
    assert.equal(badgeOf("🤖", "nerd"), ` ${String.fromCodePoint(0xF0A9E)} 🤖 worker `);
    assert.equal(badgeOf("⚙", "ascii"), " | worker ");
    assert.equal(badgeOf("@", "ascii"), " | @ worker ");
  });

  it("omits unsafe icons but keeps the profile readable", () => {
    const hostile = ["\x1b[31mX", "\x1b]0;pwned\x07", "a\nb", "\t", " ", "ab", "⚙⚙", "\u202E", "\u200D", "", "́"];
    for (const icon of hostile) {
      for (const icons of ["unicode", "nerd", "ascii"]) {
        const [line] = plain([row({ profileIcon: icon })], 100, icons);
        assert.match(line, /^ \S worker  WorkerName [·-] reading files/u, `${icons} ${JSON.stringify(icon)}: ${JSON.stringify(line)}`);
      }
    }
    assert.equal(displayableProfileIcon("\x1b[31mX", "unicode"), undefined);
    assert.equal(displayableProfileIcon(undefined, "nerd"), undefined);
    assert.equal(displayableProfileIcon("\u{F06A9}", "unicode"), undefined);
    assert.equal(displayableProfileIcon("\u{F06A9}", "nerd"), "\u{F06A9}");
  });

  it("drops the decorative icon before elapsed time, tokens or cost", () => {
    const nested = row({ name: "Impl", activity: null, profileIcon: "⚙", treePrefix: "├─ " });
    assert.equal(plain([nested], 46)[0], "├─  ⠋ worker  Impl  01:36  ↑12k ↓6.8k  $0.1230");
    assert.match(plain([nested], 60)[0], /^├─  ⠋ ⚙ worker  Impl +01:36  ↑12k ↓6\.8k  \$0\.1230$/);
    assert.equal(displayableProfileIcon("👩\u200D💻", "unicode"), "👩\u200D💻");
  });
});

describe("in-progress spinner", () => {
  const nerdSlice = (n: number) => String.fromCodePoint(0xF0A9E + n);
  const spinners = {
    unicode: { times: [0, 120, 240], frames: ["⠋", "⠙", "⠹"] },
    ascii: { times: [0, 150, 300], frames: ["|", "/", "-"] },
    nerd: { times: [0, 180, 360], frames: [nerdSlice(0), nerdSlice(1), nerdSlice(2)] },
  } as const;
  const badgeAt = (kind: string, icons: string, now: number) => {
    const theme = ansiTheme();
    const [line] = renderCompactWidgetRows([row({ kind })], 100, theme, icons as any, now);
    return { badge: theme.calls.find((call) => call.method === "style")?.text, width: visibleWidth(line) };
  };

  it("steps the badge glyph for active, running and starting agents on a fixed clock", () => {
    for (const [icons, { times, frames }] of Object.entries(spinners)) {
      for (const kind of ["active", "running", "starting"]) {
        const shown = times.map((now) => badgeAt(kind, icons, now));
        assert.deepEqual(shown.map((s) => s.badge), frames.map((frame) => ` ${frame} worker `), `${icons} ${kind}`);
        assert.equal(new Set(shown.map((s) => s.width)).size, 1, `${icons} ${kind}: width changes between frames`);
      }
    }
  });

  it("keeps waiting, stalled and finished glyphs still and distinct from the spinner", () => {
    const still = {
      unicode: { waiting: "○", stalled: "⟳", finished: "✓" },
      ascii: { waiting: "o", stalled: "!", finished: "-" },
      nerd: { waiting: "\u{F03E5}", stalled: "\u{F0159}", finished: "\u{F05E0}" },
    } as const;
    for (const [icons, { times }] of Object.entries(spinners)) {
      for (const [kind, glyph] of Object.entries(still[icons as keyof typeof still])) {
        for (const now of [...times, 1_000_000_007]) {
          assert.equal(badgeAt(kind, icons, now).badge, ` ${glyph} worker `, `${icons} ${kind} at ${now}`);
        }
      }
    }
  });
});

describe("status label", () => {
  const metrics = "01:36  ↑12k ↓6.8k  $0.1230";

  it("shows an active agent's activity right after its name, with the same metrics", () => {
    assert.equal(plain([row()], 80)[0], ` ⠋ worker  WorkerName · reading files${" ".repeat(17)}${metrics}`);
    assert.equal(plain([row()], 80, "ascii")[0], ` | worker  WorkerName - reading files${" ".repeat(12)}01:36  in 12k out 6.8k  $0.1230`);
    const nested = plain([row({ name: "Child", treePrefix: "└─ " })], 80)[0];
    assert.match(nested, /^└─  ⠋ worker  Child · reading files +01:36  ↑12k ↓6\.8k  \$0\.1230$/);
  });

  it("gives a long activity the columns the label used", () => {
    const long = row({ activity: "editing a very long file name that never ends" });
    assert.equal(plain([long], 80)[0], ` ⠋ worker  WorkerName · editing a very long file ...  ${metrics}`);
  });

  it("shows only the spinner and name for active and running agents with no visible activity", () => {
    for (const kind of ["active", "running"]) {
      for (const activity of [null, "", "   ", "\n\t ", "\x1b[31m\x1b[0m", "\x1b]0;title\x07","\u200B"]) {
        const [line] = plain([row({ kind, activity })], 80);
        assert.match(line, /^ ⠋ worker  WorkerName +01:36  ↑12k ↓6\.8k  \$0\.1230$/, `${kind} ${JSON.stringify(activity)}`);
      }
    }
  });

  it("names every other state in plain words, without brackets, when there is no activity", () => {
    const expected: Record<string, string> = {
      starting: " ⠋ worker  WorkerName · starting",
      waiting: " ○ worker  WorkerName · waiting",
      stalled: " ⟳ worker  WorkerName · no status update",
      attention: " ? worker  WorkerName · needs reply",
      finished: " ✓ worker  WorkerName",
    };
    for (const [kind, start] of Object.entries(expected)) {
      const [line] = plain([row({ kind, activity: null })], 100);
      assert.ok(line.startsWith(`${start}  `) && line.endsWith("  01:36  ↑12k ↓6.8k  $0.1230"), `${kind}: ${JSON.stringify(line)}`);
      assert.ok(!line.includes("[") && !line.includes("]"), kind);
    }
  });

  it("keeps the activity ahead of metrics when the pane is narrow", () => {
    assert.equal(plain([row()], 40)[0], " ⠋ worker  WorkerName · reading files");
    assert.equal(plain([row()], 26)[0], "⠋ Worke... · reading files");
    assert.equal(plain([row()], 22)[0], "Wor... · reading files");
  });

  it("keeps the name and needs reply ahead of metrics, in the warning color", () => {
    const attention = row({ kind: "attention", activity: null });
    assert.equal(plain([attention], 60)[0], " ? worker  WorkerName · needs reply        01:36  ↑12k ↓6.8k");
    assert.equal(plain([attention], 40)[0], " ? worker  WorkerName · needs reply");
    assert.equal(plain([attention], 24)[0], "? Worke... · needs reply");
    assert.equal(plain([attention], 20)[0], "Wor... · needs reply");
    assert.equal(plain([attention], 60, "ascii")[0], " ? worker  WorkerName - needs reply   01:36  in 12k out 6.8k");
    const theme = ansiTheme();
    plain([attention], 60, "unicode", theme);
    assert.ok(theme.calls.some((call) => call.method === "fg" && call.color === "warning" && call.text === "needs reply"));
    assert.equal(theme.calls.find((call) => call.method === "style")?.text, " ? worker ");
  });

  it("lets a supplied activity stand in for the state's default label", () => {
    for (const kind of ["running", "starting", "waiting", "stalled", "finished", "attention"]) {
      const [line] = plain([row({ kind })], 100);
      assert.match(line, new RegExp(`^ \\S worker  WorkerName · reading files +01:36  ↑12k ↓6\\.8k  \\$0\\.1230$`), kind);
    }
  });
});

describe("truncation marker", () => {
  it("keeps an ellipsis the agent wrote", () => {
    assert.equal(plain([row({ activity: "thinking…" })], 80)[0].match(/· (\S+)/)?.[1], "thinking…");
  });
});

describe("nested agent rows", () => {
  it("draws the tree prefix before the badge and keeps the root row's metrics", () => {
    const theme = ansiTheme();
    const [root, child, grandchild] = plain([
      row(),
      row({ name: "Child", treePrefix: "├─ " }),
      row({ name: "Grandchild", kind: "waiting", treePrefix: "│  └─" }),
    ], 100, "unicode", theme);
    assert.match(root, /^ ⠋ worker  WorkerName · reading files +01:36  ↑12k ↓6\.8k  \$0\.1230$/);
    assert.match(child, /^├─  ⠋ worker  Child · reading files +01:36  ↑12k ↓6\.8k  \$0\.1230$/);
    assert.match(grandchild, /^│  └─  ○ worker  Grandchild · reading files +01:36  ↑12k ↓6\.8k  \$0\.1230$/);
    assert.ok(theme.calls.every((call) => !/[├└│]/.test(call.text) || call.method === "fg"), "tree prefix is outside the badge");
  });

  it("gives up indentation, glyph, badge and icon before the name and state", () => {
    const nested = row({
      profile: "researcher", profileIcon: "⚙", name: "Grandchild", kind: "waiting", activity: null, treePrefix: "│  └─ ",
    });
    const at = (width: number, icons = "unicode") => plain([nested], width, icons)[0];
    for (let width = 16; width <= 62; width++) {
      const line = at(width);
      assert.match(line, /(\S{6,}) · waiting/u, `width ${width}: ${JSON.stringify(line)}`);
      if (width >= 19) assert.match(line, /^(│  )?└─ /, `width ${width}: ${JSON.stringify(line)}`);
    }
    assert.equal(at(16), "Gra... · waiting");
    assert.equal(at(19), "└─ Gra... · waiting");
    assert.equal(at(21), "└─ ○ Gra... · waiting");
    assert.equal(at(24), "│  └─ ○ Gra... · waiting");
    assert.equal(at(42), "│  └─  ○ researcher  Grandchild · waiting");
    assert.equal(at(43), "│  └─  ○ ⚙ researcher  Grandchild · waiting");
    assert.equal(plain([{ ...nested, treePrefix: "|  `- " }], 21, "ascii")[0], "`- o Gra... - waiting");
  });

  it("turns tree-prefix whitespace into spaces and drops its controls", () => {
    const hostile = row({
      profile: "日本語", profileIcon: "\u{F06A9}", name: "名前\x1b[31mEvil", treePrefix: "\x1b]0;pwned\x07│\t\u202E└─\n",
    });
    assert.match(plain([hostile], 80)[0], /^│ └─  ⠋ 日本語  名前Evil · reading files/);
  });

  it("keeps the glyph in a colored badge for agents without a profile", () => {
    const theme = ansiTheme();
    assert.match(plain([row({ profile: undefined, treePrefix: "└─" })], 64, "unicode", theme)[0], /^└─  ⠋  WorkerName · reading/);
    assert.equal(theme.calls.find((call) => call.method === "style")?.text, " ⠋ ");
  });

  it("shows a finished ancestor as a muted, still row without metrics", () => {
    const finished = row({ kind: "finished", activity: null, elapsed: "", usage: null });
    const child = row({ name: "Child", treePrefix: "└─ " });
    const theme = ansiTheme();
    const [ancestor, live] = plain([finished, child], 80, "unicode", theme);
    assert.equal(ancestor, " ✓ worker  WorkerName");
    assert.match(live, /^└─  ⠋ worker  Child · reading files +01:36  ↑12k ↓6\.8k  \$0\.1230$/);
    assert.equal(plain([finished], 60, "ascii")[0], " - worker  WorkerName");
    for (const now of [0, 180, 360]) {
      const nerd = renderCompactWidgetRows([finished], 60, plainTheme, "nerd", now)[0];
      assert.equal(nerd, ` ${String.fromCodePoint(0xF05E0)} worker  WorkerName`);
    }
  });
});

describe("generated rows", () => {
  const SEED = Number(process.env.WIDGET_SEED ?? 0x5eed) >>> 0;
  const CASES = Number(process.env.WIDGET_CASES ?? 600);
  const ONLY = process.env.WIDGET_CASE === undefined ? undefined : Number(process.env.WIDGET_CASE);

  function random(seed: number) {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  const PLAIN = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_/: "];
  const WIDE = ["日", "本", "語", "名", "前", "表", "🤖", "👩\u200D💻", "é"];
  const CONTROLS = [
    "\x1b[31m", "\x1b[1;4m", "\x1b[m", "\x1b[2J", "\x1b[?25l", "\x1b]0;pwned\x07",
    "\x1b]8;;https://example.invalid\x1b\\", "\x1bPq\x1b\\", "\x9b31m", "\x1b", "\x07", "\x00", "\x7f", "\n", "\r\n", "\t",
  ];
  const BIDI = ["\u202E", "\u2066", "\u200F"];
  const ICONS = [
    "⚙", "@", "🤖", "👩\u200D💻", "\u{F06A9}", "ab", "⚙⚙", " ", "", "́",
    "\x1b[31mX", "\x1b]0;pwned\x07", "a\nb", "\t", "\u202E", "\u200D",
  ];
  const KINDS = ["active", "running", "starting", "waiting", "stalled", "attention", "finished"] as const;
  const ICON_SETS = ["unicode", "nerd", "ascii"] as const;
  const CUT = /\.\.\./;
  const CONTROL = /[\x00-\x1f\x7f-\x9f]/;
  const FORMAT_CONTROL = /[\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

  type Case = { rows: any[]; width: number; icons: (typeof ICON_SETS)[number]; now: number };

  function generate(seed: number): Case {
    const next = random(seed);
    const int = (min: number, max: number) => min + Math.floor(next() * (max - min + 1));
    const pick = <T,>(items: readonly T[]): T => items[int(0, items.length - 1)];
    const chance = (p: number) => next() < p;
    const text = (maxPieces: number, extra: readonly string[] = []) => {
      let out = "";
      for (let i = int(0, maxPieces); i > 0; i--) {
        const roll = next();
        out += roll < 0.7 ? pick(PLAIN) : roll < 0.85 ? pick(WIDE) : roll < 0.95 || !extra.length ? pick(CONTROLS) : pick(extra);
      }
      return out;
    };
    const treePrefix = () => {
      const depth = int(0, 4);
      if (depth === 0) return chance(0.2) ? text(4, BIDI) : undefined;
      const ascii = chance(0.3);
      const pieces = Array.from({ length: depth - 1 }, () => pick(ascii ? ["|  ", "   "] : ["│  ", "   "]));
      pieces.push(pick(ascii ? ["|- ", "`- "] : ["├─ ", "└─ ", "└─"]));
      let prefix = pieces.join("");
      for (let i = int(0, 2); i > 0; i--) {
        const at = int(0, prefix.length);
        prefix = prefix.slice(0, at) + pick([...CONTROLS, ...BIDI]) + prefix.slice(at);
      }
      return prefix;
    };
    const usage = () => chance(0.25) ? null : {
      inputTokens: chance(0.2) ? null : int(0, 3_000_000),
      outputTokens: chance(0.2) ? null : int(0, 3_000_000),
      cost: chance(0.3) ? null : int(0, 500_000) / 10_000,
      costEstimated: chance(0.3),
      costComplete: chance(0.7),
    };
    const rows = Array.from({ length: int(1, 3) }, () => ({
      profile: chance(0.15) ? undefined : text(24),
      profileIcon: chance(0.4) ? undefined : pick(ICONS),
      name: text(chance(0.2) ? 60 : 16),
      kind: pick(KINDS),
      activity: chance(0.2) ? null : text(chance(0.3) ? 80 : 20),
      elapsed: pick(["", "01:36", "1:02:03"]),
      usage: usage(),
      treePrefix: treePrefix(),
    }));
    const width = chance(0.03) ? int(-3, 0) : chance(0.6) ? int(1, 50) : int(51, 160);
    return { rows, width, icons: pick(ICON_SETS), now: int(0, 2_000_000_000) };
  }

  function forEachCase(check: (generated: Case) => void) {
    const indices = ONLY === undefined ? Array.from({ length: CASES }, (_, i) => i) : [ONLY];
    for (const index of indices) {
      const generated = generate((SEED + Math.imul(index, 0x9e3779b1)) >>> 0);
      try {
        check(generated);
      } catch (error: any) {
        const replay = `WIDGET_SEED=${SEED} WIDGET_CASE=${index} ${JSON.stringify(generated)}`;
        throw new assert.AssertionError({ message: `${replay}\n${error.message}` });
      }
    }
  }

  const hasVisibleText = (text: string | null) =>
    !!text && stripTerminalSequences(text).replace(/[\x00-\x1f\x7f-\x9f\s]/g, "") !== "";

  it("fits every row in the width, with or without styling", () => {
    const seen = { empty: 0, narrow: 0, nested: 0, wide: 0 };
    forEachCase(({ rows, width, icons, now }) => {
      for (const theme of [plainTheme, ansiTheme()]) {
        const lines = renderCompactWidgetRows(rows, width, theme, icons, now);
        if (width <= 0) {
          assert.deepEqual(lines, []);
          seen.empty++;
          continue;
        }
        assert.equal(lines.length, rows.length);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= width, `${visibleWidth(line)} > ${width}: ${JSON.stringify(line)}`);
          const shown = stripTerminalSequences(line);
          if (/^ *[│├└|`]/.test(shown)) seen.nested++;
          if (/[　-鿿]|\p{Extended_Pictographic}/u.test(shown)) seen.wide++;
        }
        if (width < 20) seen.narrow++;
      }
    });
    if (ONLY === undefined) for (const [label, count] of Object.entries(seen)) assert.ok(count > 0, `no ${label} case`);
  });

  it("passes no control or format character from agent text to the theme or the terminal", () => {
    let hostile = 0;
    forEachCase(({ rows, width, icons, now }) => {
      if (rows.some((r) => [r.profile, r.name, r.activity, r.treePrefix].some((field) => field && CONTROL.test(field)))) hostile++;
      for (const line of renderCompactWidgetRows(rows, width, plainTheme, icons, now)) {
        const shown = line.replaceAll("\x1b[0m", "");
        assert.doesNotMatch(shown, CONTROL, JSON.stringify(line));
        assert.doesNotMatch(shown, FORMAT_CONTROL, JSON.stringify(line));
      }
      const theme = ansiTheme();
      renderCompactWidgetRows(rows, width, theme, icons, now);
      for (const call of theme.calls) assert.doesNotMatch(call.text, CONTROL, `${call.method}: ${JSON.stringify(call.text)}`);
    });
    if (ONLY === undefined) assert.ok(hostile > CASES / 4, `only ${hostile} cases carried controls`);
  });

  it("cuts text with three periods, inside the text's own color", () => {
    const cuts = { unicode: 0, nerd: 0, ascii: 0 };
    const coloredCuts = { unicode: 0, nerd: 0, ascii: 0 };
    forEachCase(({ rows, width, icons, now }) => {
      const theme = ansiTheme();
      for (const line of renderCompactWidgetRows(rows, width, theme, icons, now)) {
        const shown = stripTerminalSequences(line);
        assert.doesNotMatch(shown, /…/, JSON.stringify(shown));
        if (CUT.test(shown)) cuts[icons]++;
      }
      for (const call of theme.calls) if (call.method === "fg" && CUT.test(call.text)) coloredCuts[icons]++;
    });
    if (ONLY === undefined) {
      for (const icons of ICON_SETS) {
        assert.ok(cuts[icons] > 0, `${icons}: no cut was exercised`);
        assert.ok(coloredCuts[icons] > 0, `${icons}: no cut reached the theme`);
      }
    }
  });

  it("always shows a state's default label when there is no activity, and never a price for unknown cost", () => {
    const labels: Record<string, string> = {
      starting: "starting", waiting: "waiting", stalled: "no status update", attention: "needs reply",
    };
    forEachCase(({ rows, width, icons, now }) => {
      renderCompactWidgetRows(rows, width, plainTheme, icons, now).forEach((raw, i) => {
        const line = stripTerminalSequences(raw);
        const label = labels[rows[i].kind];
        if (label && !hasVisibleText(rows[i].activity)) {
          const kept = line.includes(label) || (width < 8
            ? line.startsWith(label.slice(0, 1)) && visibleWidth(line) === width
            : line.includes(label.slice(0, 5)) && line.endsWith("..."));
          assert.ok(kept, `${label} at ${width}: ${JSON.stringify(line)}`);
        }
        assert.ok(!/\[(active|running|starting|waiting|stalled|finished)\]/.test(line), JSON.stringify(line));
        if (rows[i].usage?.cost == null) assert.doesNotMatch(line, /\$/, JSON.stringify(line));
      });
    });
  });
});
