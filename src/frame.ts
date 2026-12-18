/**
 * Edges around the pasted-image previews.
 *
 * The pending preview (a widget above the editor) and the transcript entry are
 * both drawn by this extension, so they are the one place where pi-clipboard can
 * put a border without asking pi for permission. pi-tui's `Box` has no borders —
 * pi's own boxes and pi-tidy's rounded frames are drawn line by line — so this
 * module does the same thing with the terminal's box-drawing characters.
 *
 * ## Whose style it is
 *
 * pi-tidy cannot style these surfaces: it patches pi's own component classes
 * (`ToolExecutionComponent`, `UserMessageComponent`, `CustomMessageComponent`,
 * compaction/branch boxes) and has no registry for a third-party widget or an
 * `registerEntryRenderer` entry. So instead of duplicating a look that drifts,
 * this reads pi-tidy's config from pi's `settings.json` and follows it:
 *
 * - `tidy.style` (`rail` | `frame`) decides the shape;
 * - `tidy.messageBorderColors.user` decides the colour (the image is part of
 *   the user's message, not an error, so the `custom` warning colour would be
 *   wrong);
 * - no tidy config at all → `rail` in the theme's `border` colour, which is
 *   what pi-tidy defaults to;
 * - `tidy.enabled: false` → no edges, because tidy is drawing none either.
 *
 * The config is read when the preview component is built (on paste, removal, or
 * transcript render), not on every frame, and never throws: a malformed
 * `settings.json` must not break a paste.
 */

import {
  foregroundAnsi,
  getTerminalColorMode,
  parseColor,
  truncateToWidth,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agentDir } from "./settings.ts";
import type { RendererTheme } from "./preview.ts";

export type FrameStyle = "rail" | "frame" | "off";

/** The resolved edge: a shape and a way to colour its characters. */
export interface FrameLook {
  style: Exclude<FrameStyle, "off">;
  paint(text: string): string;
}

export interface TidyFrameConfig {
  style: FrameStyle;
  /** A pi theme colour name, or `#rrggbb`. */
  color: string;
}

/** pi-tidy's own defaults, used when the extension is not installed. */
const DEFAULT_TIDY: TidyFrameConfig = { style: "rail", color: "border" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * Read pi-tidy's frame settings out of pi's `settings.json`.
 *
 * `toolbox` is the pre-rename key pi-tidy still honours, so it is honoured here
 * too: a user who never migrated would otherwise get the default look while
 * their messages moved to the new style.
 */
export function readTidyFrameConfig(settingsPath = join(agentDir(), "settings.json")): TidyFrameConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(settingsPath, "utf8"));
  } catch {
    return { ...DEFAULT_TIDY };
  }
  if (!isRecord(parsed)) return { ...DEFAULT_TIDY };
  const tidy = isRecord(parsed.tidy) ? parsed.tidy : isRecord(parsed.toolbox) ? parsed.toolbox : null;
  if (!tidy) return { ...DEFAULT_TIDY };
  if (tidy.enabled === false) return { ...DEFAULT_TIDY, style: "off" };
  // `rules` is what pi-tidy called a rail before 0.11; both are a rail here.
  const style: FrameStyle = tidy.style === "frame" ? "frame" : "rail";
  const colors = isRecord(tidy.messageBorderColors) ? tidy.messageBorderColors : null;
  const user = colors?.user;
  const color = typeof user === "string" && user.trim() ? user.trim() : DEFAULT_TIDY.color;
  return { style, color };
}

/**
 * Turn a config into a drawing instruction.
 *
 * Returns `null` for `off` so the caller can skip the wrapper entirely rather
 * than render a component that adds nothing.
 */
export function resolveFrameLook(theme: RendererTheme, config = readTidyFrameConfig()): FrameLook | null {
  if (config.style === "off") return null;
  return { style: config.style, paint: makePaint(theme, config.color) };
}

/**
 * A colour function for a theme token or a `#rrggbb` value.
 *
 * `theme.fg` throws on an unknown token, and pi-tidy's config accepts hex, so
 * both are tried and a bad value falls back to `border` — the default pi-tidy
 * uses for messages. `theme.fg` is probed with the token before it is used on
 * text because the failure is the probe's only purpose.
 */
function makePaint(theme: RendererTheme, token: string): (text: string) => string {
  try {
    theme.fg(token as Parameters<RendererTheme["fg"]>[0], "");
    return (text) => theme.fg(token as Parameters<RendererTheme["fg"]>[0], text);
  } catch {
    // Not a theme token; maybe a hex colour.
  }
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/i.test(token)) {
    try {
      const ansi = foregroundAnsi(parseColor(token), getTerminalColorMode());
      if (ansi) return (text) => `${ansi}${text}\x1b[39m`;
    } catch {
      // Fall through to the theme border.
    }
  }
  return (text) => theme.fg("border", text);
}

/** Pad or clip one line to exactly `width` visible cells. */
function fit(line: string, width: number): string {
  const visible = visibleWidth(line);
  if (visible === width) return line;
  if (visible > width) return truncateToWidth(line, width);
  return line + " ".repeat(width - visible);
}

/**
 * A component wrapped in an edge.
 *
 * The content is rendered two cells narrower than the available width, one for
 * each side, exactly like pi-tidy's frame: a rail draws full-width rules with a
 * blank column on each side, a frame draws corners and `│` sides. Mouse events
 * are forwarded with the content's own coordinates, because the right-click
 * removal lives on the caption and the picture inside — a wrapper that swallowed
 * the event would make the images unremovable in fullscreen mode.
 */
export class Framed implements Component {
  private readonly child: Component;
  private readonly look: FrameLook;

  constructor(child: Component, look: FrameLook) {
    this.child = child;
    this.look = look;
  }

  invalidate(): void {
    this.child.invalidate?.();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (!this.child.handleMouse) return undefined;
    const y = event.y - 1;
    // A frame spends one cell on each side bar and one on the padding inside
    // it; a rail spends only the blank column on each side (see `render`).
    const pad = this.look.style === "frame" ? 2 : 1;
    const inner = Math.max(1, event.width - pad * 2);
    const x = event.x - pad;
    const height = Math.max(1, event.height - 2);
    if (y < 0 || y >= height || x < 0 || x >= inner) return undefined;
    return this.child.handleMouse({ ...event, x, y, width: inner, height });
  }

  render(width: number): readonly string[] {
    // Narrower than the two sides plus something to look at: leave the content
    // alone rather than printing a frame around nothing.
    if (width < 6) return this.child.render(width);
    const { paint, style } = this.look;
    // A frame needs room for its bars plus one cell of breathing space inside
    // them; a rail's sides are already blank.
    const pad = style === "frame" ? 2 : 1;
    const inner = Math.max(1, width - pad * 2);
    const lines = this.child.render(inner);
    if (lines.length === 0) return [];
    const rows = lines.map((line) => {
      const body = ` ${fit(line, inner)} `;
      return style === "frame" ? `${paint("│")}${body}${paint("│")}` : body;
    });
    const top = style === "frame" ? paint(`╭${`─`.repeat(width - 2)}╮`) : paint(`─`.repeat(width));
    const bottom = style === "frame" ? paint(`╰${`─`.repeat(width - 2)}╯`) : paint(`─`.repeat(width));
    return [top, ...rows, bottom];
  }
}
