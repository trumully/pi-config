import {
  colorToRgb,
  replaceControlCharacters,
  rgbColor,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  type Color,
} from "@earendil-works/pi-tui";
import type { StatusIconSet, SubagentStatusKind } from "./status.ts";
import type { RunUsage } from "./usage.ts";

export interface WidgetTheme {
  fg(color: string, text: string): string;
  bold(text: string): string;
  style?(text: string, options: { fg?: string | Color; bg?: string | Color; bold?: boolean }): string;
  colors?: Readonly<Record<string, Color>>;
}

export const plainWidgetTheme: WidgetTheme = {
  fg: (_color, text) => text,
  bold: (text) => text,
};

/** "attention" means the agent needs a person: an unanswered question or a blocking dialog. */
export type WidgetStatusKind = SubagentStatusKind | "finished" | "attention";

export interface WidgetRow {
  profile: string | undefined;
  name: string;
  kind: WidgetStatusKind;
  /** Shown after the name; when blank, the kind's default label is shown instead. */
  activity: string | null;
  elapsed: string;
  usage: RunUsage | null;
  profileIcon?: string;
  treePrefix?: string;
}

const PRIVATE_USE = /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;
const UNSAFE_ICON = /[\p{Cc}\p{Cs}\p{Cn}\p{Z}\s]|(?!\u200D)\p{Cf}/u;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function displayableProfileIcon(icon: string | undefined, icons: StatusIconSet): string | undefined {
  if (!icon || UNSAFE_ICON.test(icon) || stripTerminalSequences(icon) !== icon) return undefined;
  if ([...graphemes.segment(icon)].length !== 1) return undefined;
  const width = visibleWidth(icon);
  if (width < 1 || width > 2) return undefined;
  if (icons === "ascii" && !/^[\x21-\x7e]$/.test(icon)) return undefined;
  if (icons !== "nerd" && PRIVATE_USE.test(icon)) return undefined;
  return icon;
}

export function formatWidgetTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

export function isAnimatedWidgetKind(kind: WidgetStatusKind): boolean {
  return kind === "active" || kind === "running" || kind === "starting";
}

interface GlyphSet {
  spinner: readonly string[];
  frameMs: number;
  still: Record<Exclude<WidgetStatusKind, "active" | "running" | "starting">, string>;
  input: string;
  output: string;
  separator: string;
}

const ELLIPSIS = "...";

const NERD_LOADER_START = 0xf0a9e;
const NERD_LOADER_FRAMES = 8;
const NERD_WAITING = "\u{F03E5}";
const NERD_STALLED = "\u{F0159}";
const NERD_FINISHED = "\u{F05E0}";
const NERD_ATTENTION = "\u{F02D7}";

const GLYPHS: Record<StatusIconSet, GlyphSet> = {
  unicode: {
    spinner: ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"],
    frameMs: 120,
    still: { waiting: "○", stalled: "⟳", finished: "✓", attention: "?" },
    input: "↑",
    output: "↓",
    separator: " · ",
  },
  nerd: {
    spinner: Array.from({ length: NERD_LOADER_FRAMES }, (_, i) => String.fromCodePoint(NERD_LOADER_START + i)),
    frameMs: 180,
    still: { waiting: NERD_WAITING, stalled: NERD_STALLED, finished: NERD_FINISHED, attention: NERD_ATTENTION },
    input: "↑",
    output: "↓",
    separator: " · ",
  },
  ascii: {
    spinner: ["|", "/", "-", "\\"],
    frameMs: 150,
    still: { waiting: "o", stalled: "!", finished: "-", attention: "?" },
    input: "in ",
    output: "out ",
    separator: " - ",
  },
};

function statusGlyph(glyphs: GlyphSet, kind: WidgetStatusKind, now: number): string {
  if (!isAnimatedWidgetKind(kind)) return glyphs.still[kind as keyof GlyphSet["still"]];
  const frames = glyphs.spinner;
  const step = Math.floor(now / glyphs.frameMs) % frames.length;
  return frames[(step + frames.length) % frames.length];
}

export function widgetSpinnerFrameMs(icons: StatusIconSet): number {
  return GLYPHS[icons].frameMs;
}

function usageParts(usage: RunUsage | null, glyphs: GlyphSet): string[] {
  if (!usage) return [];
  const parts: string[] = [];
  const tokens = [
    usage.inputTokens === null ? null : `${glyphs.input}${formatWidgetTokens(usage.inputTokens)}`,
    usage.outputTokens === null ? null : `${glyphs.output}${formatWidgetTokens(usage.outputTokens)}`,
  ].filter((part) => part !== null);
  if (tokens.length > 0) parts.push(tokens.join(" "));
  if (usage.cost !== null) {
    parts.push(`${usage.costEstimated ? "~" : ""}$${usage.cost.toFixed(4)}${usage.costComplete ? "" : "+?"}`);
  }
  return parts;
}

function kindColor(kind: WidgetStatusKind): string {
  if (kind === "stalled") return "error";
  if (kind === "attention") return "warning";
  if (kind === "waiting" || kind === "starting" || kind === "finished") return "muted";
  return "accent";
}

const ROLE_COLORS = ["accent", "success", "mdHeading", "mdLink", "syntaxKeyword", "syntaxFunction", "syntaxType", "syntaxString"];

export function profileColor(profile: string): string {
  let hash = 0;
  for (const char of profile) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  return ROLE_COLORS[hash % ROLE_COLORS.length];
}

function contrastColor(background: Color): Color {
  const { r, g, b } = colorToRgb(background);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255 > 0.55 ? rgbColor(0, 0, 0) : rgbColor(255, 255, 255);
}

function badge(theme: WidgetTheme, label: string, color: string): string {
  const background = theme.colors?.[color];
  if (theme.style && background) {
    return theme.style(label, { bg: background, fg: contrastColor(background), bold: true });
  }
  return theme.bold(theme.fg(color, label));
}

export function renderCompactWidgetRows(
  rows: WidgetRow[],
  width: number,
  theme: WidgetTheme = plainWidgetTheme,
  icons: StatusIconSet = "unicode",
  now = Date.now(),
): string[] {
  if (width <= 0) return [];
  return rows.map((row) => renderCompactRow(row, width, theme, icons, now));
}

export function sanitizeDisplayText(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text)).replace(/\s+/g, " ").trim();
}

export function sanitizeTreePrefix(prefix: string): string {
  return replaceControlCharacters(stripTerminalSequences(prefix))
    .replace(/\p{Cf}/gu, "")
    .replace(/\s/g, " ")
    .trimEnd();
}

function truncatePlain(text: string, width: number, ellipsis: string): string {
  if (visibleWidth(text) <= width) return text;
  const room = width - visibleWidth(ellipsis);
  if (room <= 0) return sliceByColumn(text, 0, width, true);
  return `${sliceByColumn(text, 0, room, true)}${ellipsis}`;
}

const GAP = "  ";
const MIN_NAME_WIDTH = 6;
const MIN_BADGE_LABEL_WIDTH = 5;
const MIN_LABEL_WIDTH = 8;
const LABEL_RESERVE_WIDTH = 24;

const DEFAULT_LABELS: Record<WidgetStatusKind, string> = {
  active: "",
  running: "",
  finished: "",
  starting: "starting",
  waiting: "waiting",
  stalled: "no status update",
  attention: "needs reply",
};

interface Identity {
  tree: string;
  badgeText: string;
  glyph: string;
  name: string;
  label: string;
}

function fitIdentity(
  row: { profile: string; profileIcon: string; treePrefix: string; name: string; kind: WidgetStatusKind; label: string },
  fullWidth: number,
  glyphs: GlyphSet,
  now: number,
): Identity {
  const label = row.label;
  const labelWidth = visibleWidth(label);
  const joinWidth = labelWidth > 0 ? visibleWidth(glyphs.separator) : 0;
  const fullNameWidth = visibleWidth(row.name);
  const minName = Math.min(fullNameWidth, MIN_NAME_WIDTH);
  const nameAndLabel = (nameWidth: number) => nameWidth + (nameWidth > 0 ? joinWidth : 0) + labelWidth;
  const shortName = (room: number) =>
    room >= fullNameWidth ? row.name : truncatePlain(row.name, room, ELLIPSIS);

  if (nameAndLabel(minName) > fullWidth) {
    const bare = { tree: "", badgeText: "", glyph: "" };
    if (!label) return { ...bare, name: shortName(fullWidth), label };
    const labelRoom = fullWidth - minName - joinWidth;
    if (row.name && labelRoom >= MIN_LABEL_WIDTH) {
      return { ...bare, name: shortName(minName), label: truncatePlain(label, labelRoom, ELLIPSIS) };
    }
    const nameRoom = fullWidth - labelWidth - joinWidth;
    if (row.name && nameRoom >= 1 + visibleWidth(ELLIPSIS)) return { ...bare, name: shortName(nameRoom), label };
    return { ...bare, name: "", label: truncatePlain(label, fullWidth, ELLIPSIS) };
  }

  const kindGlyph = statusGlyph(glyphs, row.kind, now);
  const glyphWidth = visibleWidth(kindGlyph) + 1;

  const treeWidth = (text: string) => (text ? visibleWidth(text) + 1 : 0);
  const connector = row.treePrefix.split(" ").at(-1) ?? "";
  const base = nameAndLabel(minName);
  let tree = base + treeWidth(connector) <= fullWidth ? connector : "";
  const glyphRoom = base + treeWidth(tree) + glyphWidth <= fullWidth ? glyphWidth : 0;
  if (tree && base + treeWidth(row.treePrefix) + glyphRoom <= fullWidth) tree = row.treePrefix;
  const width = fullWidth - treeWidth(tree);

  let glyph = nameAndLabel(minName) + glyphWidth <= width ? kindGlyph : "";

  let badgeText = "";
  if (glyph) {
    const badgeFor = (text: string) => ` ${[kindGlyph, text].filter(Boolean).join(" ")} `;
    const fits = (text: string, nameWidth: number) => visibleWidth(text) + 1 + nameAndLabel(nameWidth) <= width;
    const iconBadge = badgeFor([row.profileIcon, row.profile].filter(Boolean).join(" "));
    const fullBadge = badgeFor(row.profile);
    if (row.profileIcon && fits(iconBadge, fullNameWidth)) {
      badgeText = iconBadge;
    } else if (row.profile && fits(fullBadge, minName)) {
      badgeText = fullBadge;
    } else if (row.profile) {
      const textRoom = width - visibleWidth(badgeFor("")) - 2 - nameAndLabel(fullNameWidth);
      const minText = Math.min(visibleWidth(row.profile), MIN_BADGE_LABEL_WIDTH);
      if (textRoom >= minText) badgeText = badgeFor(truncatePlain(row.profile, textRoom, ELLIPSIS));
    }
    if (!badgeText && fits(badgeFor(""), fullNameWidth)) badgeText = badgeFor("");
    if (badgeText) glyph = "";
  }

  const used = badgeText ? visibleWidth(badgeText) + 1 : glyph ? glyphWidth : 0;
  const nameRoom = width - used - labelWidth - (row.name ? joinWidth : 0);
  return { tree, badgeText, glyph, name: row.name ? shortName(nameRoom) : "", label };
}

function renderCompactRow(
  untrusted: WidgetRow,
  width: number,
  theme: WidgetTheme,
  icons: StatusIconSet,
  now: number,
): string {
  const glyphs = GLYPHS[icons];
  const activity = untrusted.activity ? sanitizeDisplayText(untrusted.activity) : "";
  const fullLabel = visibleWidth(activity) > 0 ? activity : (DEFAULT_LABELS[untrusted.kind] ?? "");
  const row = {
    ...untrusted,
    profile: untrusted.profile ? sanitizeDisplayText(untrusted.profile) : "",
    profileIcon: displayableProfileIcon(untrusted.profileIcon, icons) ?? "",
    treePrefix: untrusted.treePrefix ? sanitizeTreePrefix(untrusted.treePrefix) : "",
    name: sanitizeDisplayText(untrusted.name),
    label: truncatePlain(fullLabel, LABEL_RESERVE_WIDTH, ELLIPSIS),
  };
  const color = row.profile ? profileColor(row.profile) : "accent";
  const stateColor = kindColor(row.kind);
  const labelColor = row.kind === "active" || row.kind === "running" ? "dim" : stateColor;
  const separatorWidth = visibleWidth(glyphs.separator);
  const metrics = [row.elapsed, ...usageParts(row.usage, glyphs)].filter(Boolean);
  const layout = (identity: Identity) => {
    const leftWidth =
      (identity.tree ? visibleWidth(identity.tree) + 1 : 0) +
      (identity.badgeText ? visibleWidth(identity.badgeText) + 1 : 0) +
      (identity.glyph ? visibleWidth(identity.glyph) + 1 : 0) +
      visibleWidth(identity.name) +
      (identity.name && identity.label ? separatorWidth : 0) +
      visibleWidth(identity.label);
    let right = "";
    let shown = 0;
    for (const part of metrics) {
      const candidate = right ? `${right}${GAP}${part}` : part;
      if (leftWidth + GAP.length + visibleWidth(candidate) > width) break;
      right = candidate;
      shown++;
    }
    return { identity, leftWidth, right, shown };
  };
  let fitted = layout(fitIdentity(row, width, glyphs, now));
  if (row.profileIcon) {
    const withoutIcon = layout(fitIdentity({ ...row, profileIcon: "" }, width, glyphs, now));
    if (withoutIcon.shown > fitted.shown) fitted = withoutIcon;
  }
  const { identity: { tree, badgeText, glyph, name }, right } = fitted;
  let { identity: { label }, leftWidth } = fitted;
  const rightWidth = right ? GAP.length + visibleWidth(right) : 0;

  const reservedWidth = visibleWidth(label);
  if (label && visibleWidth(fullLabel) > reservedWidth) {
    const room = width - rightWidth - (leftWidth - reservedWidth);
    if (room > reservedWidth) {
      label = truncatePlain(fullLabel, room, ELLIPSIS);
      leftWidth += visibleWidth(label) - reservedWidth;
    }
  }

  const pad = right ? width - leftWidth - visibleWidth(right) : 0;
  const line = [
    tree ? `${theme.fg("muted", tree)} ` : "",
    badgeText ? `${badge(theme, badgeText, color)} ` : "",
    glyph ? `${theme.fg(stateColor, glyph)} ` : "",
    name ? theme.fg(color, name) : "",
    name && label ? theme.fg("dim", glyphs.separator) : "",
    label ? theme.fg(labelColor, label) : "",
    " ".repeat(Math.max(0, pad)),
    right ? theme.fg("muted", right) : "",
  ].join("");
  return visibleWidth(line) > width ? truncateToWidth(line, width, ELLIPSIS) : line;
}
