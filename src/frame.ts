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
  /**
   * Draw the side bars even on the rows a picture occupies.
   *
   * Only safe when the renderer paints images after the text of the frame (pi's
   * fullscreen/alt-screen does), otherwise the bars are written over the
   * picture — the 0.0.6 bug. Off in regular mode, where the picture is drawn in
   * line order and must keep its placeholder rows empty.
   */
  closed?: boolean;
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
  // The pasted image is part of the user's message, so it follows the user
  // surface's own style when pi-tidy has one (`userMessageStyle`), not the
  // global `style` that governs tool boxes. That is what lets a user frame
  // their messages and pasted images while tools stay rails.
  // `rules` is what pi-tidy called a rail before 0.11; `off` is pi's own look.
  const surface = tidy.userMessageStyle ?? tidy.style;
  const style: FrameStyle = surface === "frame" ? "frame" : surface === "off" ? "off" : "rail";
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
export function resolveFrameLook(
  theme: RendererTheme,
  config = readTidyFrameConfig(),
  closed = false,
): FrameLook | null {
  if (config.style === "off") return null;
  return { style: config.style, paint: makePaint(theme, config.color), closed };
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

/**
 * Pad or clip one line to exactly `width` visible cells.
 *
 * Trailing spaces are dropped first: pi-tui's `Text` pads to the width it was
 * rendered at, and clipping the padding with `truncateToWidth` would put an
 * ellipsis inside a caption that fits exactly.
 */
function fit(line: string, width: number): string {
  const content = line.replace(/ +$/, "");
  const visible = visibleWidth(content);
  if (visible === width) return content;
  if (visible > width) return truncateToWidth(content, width);
  return content + " ".repeat(width - visible);
}

/** The two inline-image sequences a terminal line can carry. */
const KITTY_IMAGE = "\x1b_G";
const ITERM2_IMAGE = "\x1b]1337;File=";

/** Whether a line carries an image rather than text. */
function isImageLine(line: string): boolean {
  return line.includes(KITTY_IMAGE) || line.includes(ITERM2_IMAGE);
}

/**
 * The cells a picture occupies, read from its escape.
 *
 * A Kitty line has no visible width (the whole payload is an APC sequence), and
 * an iTerm2 line has none either, so `visibleWidth` would say 0 and the box
 * would collapse to the caption. Kitty carries the cell count in `c=`; iTerm2
 * in `width=`. Anything unparseable is 0 and the picture then extends past the
 * box, which is better than clipping it.
 */
function imageCellWidth(line: string): number {
  const kitty = /\x1b_G([^;]*);/.exec(line)?.[1];
  if (kitty !== undefined) {
    const cells = /(?:^|,)c=(\d+)(?:,|$)/.exec(kitty);
    if (cells?.[1] !== undefined) return Number.parseInt(cells[1], 10);
  }
  const iterm = /\x1b\]1337;File=([^:]*):/.exec(line)?.[1];
  if (iterm !== undefined) {
    const cells = /(?:^|;)width=(\d+)(?:;|$)/.exec(iterm);
    if (cells?.[1] !== undefined) return Number.parseInt(cells[1], 10);
  }
  return 0;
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
 *
 * **Rows that belong to an image are passed through untouched, and the blank
 * rows under it stay empty.** pi-tui counts the rows a kitty image covers by
 * walking forward while the following lines are empty
 * (`getKittyImageReservedRows`); padding them to the width — which a frame
 * otherwise does to every row — told it an image was one row tall, so the next
 * redraw cleared it and the transcript showed `Attached 1 image` over twenty
 * blank rows while the picture was gone. The picture draws over those rows
 * anyway, so the missing side bars are not visible, and a frame must never
 * truncate an image line either (iTerm2 images are one long OSC sequence, and
 * `visibleWidth` counts the payload).
 */
export class Framed implements Component {
  private readonly child: Component;
  private readonly look: FrameLook;
  /** The content width of the last render, so mouse coordinates match it. */
  private innerWidth: number | undefined;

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
    // The box is sized to its content, not to the terminal, so a click far to
    // the right is outside it even though the component's rect spans the row.
    const inner = this.innerWidth ?? Math.max(1, event.width - pad * 2);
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
    const available = Math.max(1, width - pad * 2);
    const lines = this.child.render(available);
    if (lines.length === 0) return [];

    // Size the edge to what it contains, the way pi-tidy frames a message: the
    // widest row plus the bars and their inner padding, never the whole
    // terminal. A picture counts by the cells it occupies (`c=`/`width=`), not
    // by `visibleWidth`, which is 0 for an escape-only line.
    let needed = 0;
    for (const line of lines) {
      // pi-tui's `Text` pads every line to the width it was given, so measure
      // the content: trailing spaces are padding, not width. Without this the
      // edge always spanned the terminal even around one short caption.
      const content = line.replace(/ +$/, "");
      needed = Math.max(needed, isImageLine(line) ? imageCellWidth(line) : visibleWidth(content));
    }
    const boxWidth = Math.min(width, Math.max(6, needed + pad * 2));
    const inner = Math.max(1, boxWidth - pad * 2);
    this.innerWidth = inner;

    // Mark the rows an image owns: its own line, plus the blank rows directly
    // after it. They go through byte-for-byte, because pi-tui's renderer uses
    // their emptiness to work out the image's height and to crop it on scroll.
    const imageRows = new Set<number>();
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (!isImageLine(line)) continue;
      imageRows.add(index);
      for (let next = index + 1; next < lines.length; next += 1) {
        const body = lines[next] ?? "";
        if (body.trim() !== "") break;
        imageRows.add(next);
      }
    }

    const bars = style === "frame";
    const rows = lines.map((line, index) => {
      if (imageRows.has(index)) {
        if (!this.look.closed) return isImageLine(line) ? line : "";
        // The anchor line cannot carry the right bar after the image: `C=1`
        // leaves the cursor at the image's first cell, so a suffix would be
        // printed over the picture's top-left corner. Draw the bar first, at
        // its absolute column, then come back to where the picture starts.
        if (isImageLine(line)) {
          return `${paint("│")} \x1b[${boxWidth}G${paint("│")}\x1b[3G${line}`;
        }
        return `${paint("│")} ${fit("", inner)} ${paint("│")}`;
      }
      const body = ` ${fit(line, inner)} `;
      return bars ? `${paint("│")}${body}${paint("│")}` : body;
    });
    const top = style === "frame" ? paint(`╭${`─`.repeat(Math.max(0, boxWidth - 2))}╮`) : paint(`─`.repeat(boxWidth));
    const bottom = style === "frame" ? paint(`╰${`─`.repeat(Math.max(0, boxWidth - 2))}╯`) : paint(`─`.repeat(boxWidth));
    return [top, ...rows, bottom];
  }
}
