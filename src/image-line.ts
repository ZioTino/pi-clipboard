/**
 * Inline-image lines.
 *
 * A picture in the transcript is an escape sequence, not text: it carries no
 * visible width, and its cell size lives in the control keys (`c=` for Kitty,
 * `width=` for iTerm2). Both the frame and the image grid need to measure it
 * the same way.
 */

/** The two inline-image sequences a terminal line can carry. */
const KITTY_IMAGE = "\x1b_G";
const ITERM2_IMAGE = "\x1b]1337;File=";

import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

/** Whether a line carries an image rather than text. */
export function isImageLine(line: string): boolean {
  return line.includes(KITTY_IMAGE) || line.includes(ITERM2_IMAGE);
}

/**
 * The cells a picture occupies, read from its escape.
 *
 * `visibleWidth` is 0 for these lines (the whole payload is an escape), so a
 * frame or a grid that used it would collapse around the caption instead of the
 * picture. Anything unparseable is 0: the picture then extends past the box,
 * which is better than clipping it.
 */
export function imageCellWidth(line: string): number {
  const kitty = /\x1b_G([^;]*);/.exec(line)?.[1];
  if (kitty !== undefined) {
    const cells = /(?:^|,)c=(\d+)(?:,|$)/.exec(kitty);
    if (cells?.[1] !== undefined) return Number.parseInt(cells[1], 10);
  }
  const iterm = /\x1b]1337;File=([^:]*):/.exec(line)?.[1];
  if (iterm !== undefined) {
    const cells = /(?:^|;)width=(\d+)(?:;|$)/.exec(iterm);
    if (cells?.[1] !== undefined) return Number.parseInt(cells[1], 10);
  }
  return 0;
}

/**
 * Pad or clip one line to exactly `width` visible cells.
 *
 * Trailing spaces are dropped first: pi-tui's `Text` pads to the width it was
 * rendered at, and clipping that padding with `truncateToWidth` would put an
 * ellipsis inside a caption that fits exactly.
 */
export function fit(line: string, width: number): string {
  const content = line.replace(/ +$/, "");
  const visible = visibleWidth(content);
  if (visible === width) return content;
  if (visible > width) return truncateToWidth(content, width);
  return content + " ".repeat(width - visible);
}
