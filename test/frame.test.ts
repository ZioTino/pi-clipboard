import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Framed, readTidyFrameConfig, resolveFrameLook, type FrameLook } from "../src/frame.ts";
import { visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

/**
 * Edges around the pasted-image previews.
 *
 * pi-tidy cannot style these surfaces (see `frame.ts`), so pi-clipboard follows
 * `tidy.style` and `tidy.messageBorderColors.user` from pi's `settings.json`
 * itself. These tests cover the config reading, the colour resolution (theme
 * name, hex, unknown token fallback) and the drawing, including the mouse
 * offset that keeps right-click removal working through the wrapper.
 */

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "pi-clipboard-frame-"));
}

function settingsFile(tidy: unknown, key = "tidy"): string {
  const path = join(scratch(), "settings.json");
  writeFileSync(path, JSON.stringify({ [key]: tidy }));
  return path;
}

/** A theme that knows only the tokens pi would know; anything else throws, like pi's. */
const KNOWN_COLORS: Record<string, string> = { accent: "94", border: "90", text: "39", muted: "39", dim: "39" };
const theme = {
  fg(color: string, text: string): string {
    const code = KNOWN_COLORS[color];
    if (code === undefined) throw new Error(`Unknown theme color: ${color}`);
    return `\x1b[${code}m${text}\x1b[39m`;
  },
};

const plain: FrameLook = { style: "rail", paint: (text) => text };

function child(lines: string[], onMouse?: (event: TuiMouseEvent) => void): Component {
  return {
    render: () => lines,
    invalidate: () => {},
    handleMouse: onMouse
      ? (event) => {
          onMouse(event);
          return undefined;
        }
      : undefined,
  } as Component;
}

// ── reading pi-tidy's config ───────────────────────────────────────────────

test("no settings file means pi-tidy's default rail in the border colour", () => {
  assert.deepEqual(readTidyFrameConfig(join(scratch(), "absent.json")), { style: "rail", color: "border" });
});

test("tidy.style and messageBorderColors.user are followed", () => {
  const path = settingsFile({ style: "frame", messageBorderColors: { user: "accent" } });
  assert.deepEqual(readTidyFrameConfig(path), { style: "frame", color: "accent" });
});

test("the user surface's own style wins, so only messages and images get frames", () => {
  // pi-tidy's `style` governs tool boxes; `userMessageStyle` governs the user's
  // messages. A pasted image belongs to the user's message, so it follows the
  // latter — this is what lets tools stay rails while messages get frames.
  const onlyUser = settingsFile({ style: "rail", userMessageStyle: "frame" });
  assert.deepEqual(readTidyFrameConfig(onlyUser), { style: "frame", color: "border" });

  const userRail = settingsFile({ style: "frame", userMessageStyle: "rail" });
  assert.equal(readTidyFrameConfig(userRail).style, "rail");

  const userOff = settingsFile({ userMessageStyle: "off" });
  assert.equal(readTidyFrameConfig(userOff).style, "off");
});

test("the pre-rename toolbox key is followed too", () => {
  const path = settingsFile({ style: "frame" }, "toolbox");
  assert.equal(readTidyFrameConfig(path).style, "frame");
});

test("a disabled pi-tidy draws no edge here either", () => {
  const path = settingsFile({ enabled: false, style: "frame" });
  assert.equal(readTidyFrameConfig(path).style, "off");
});

test("an unknown style or missing colour falls back, and bad JSON is ignored", () => {
  assert.deepEqual(readTidyFrameConfig(settingsFile({ style: "diagonal" })), { style: "rail", color: "border" });
  assert.deepEqual(readTidyFrameConfig(settingsFile({ messageBorderColors: { user: "  " } })), {
    style: "rail",
    color: "border",
  });
  const broken = join(scratch(), "settings.json");
  writeFileSync(broken, "{");
  assert.deepEqual(readTidyFrameConfig(broken), { style: "rail", color: "border" });
});

// ── turning the config into a drawing instruction ──────────────────────────

test("off resolves to no wrapper at all", () => {
  assert.equal(resolveFrameLook(theme, { style: "off", color: "border" }), null);
});

test("a theme token is used through the theme", () => {
  const look = resolveFrameLook(theme, { style: "rail", color: "accent" });
  assert.equal(look?.paint("x"), "\x1b[94mx\x1b[39m");
});

test("a hex colour becomes an ANSI foreground, and an unknown token falls back to border", () => {
  const hex = resolveFrameLook(theme as never, { style: "frame", color: "#ff0000" })?.paint("x") ?? "";
  assert.match(hex, /\x1b\[(?:38;[25];|9[0-7]m)/);
  assert.ok(hex.endsWith("\x1b[39m"));

  const unknown = resolveFrameLook(theme as never, { style: "rail", color: "not-a-token" });
  assert.equal(unknown?.paint("x"), theme.fg("border", "x"));
});

// ── drawing ────────────────────────────────────────────────────────────────

test("a rail puts a full-width rule above and below, with a blank column each side", () => {
  const lines = new Framed(child(["hello"]), plain).render(10);

  // The edge is sized to its content: "hello" plus one blank column a side.
  assert.deepEqual(lines, ["─".repeat(7), " hello ", "─".repeat(7)]);
  assert.equal(lines[1]?.length, 7);
});

test("a frame draws rounded corners and side bars", () => {
  const lines = new Framed(child(["hello", "hi"]), { style: "frame", paint: (t) => t }).render(9);

  assert.deepEqual(lines, ["╭───────╮", "│ hello │", "│ hi    │", "╰───────╯"]);
});

test("a closed frame draws its sides around the picture's rows, in fullscreen style", () => {
  // Fullscreen paints images after the text, so the picture's rows can carry
  // bars. The anchor row gets the left bar only: a suffix would be printed at
  // the image's own top-left cell. The blank rows under it get both bars.
  const kitty = "\x1b_Ga=T,f=100,C=1,c=2,r=3,i=7;QUJD\x1b\\";
  const lines = new Framed(child(["hi", kitty, "", ""]), { style: "frame", paint: (t) => t, closed: true }).render(9);

  assert.equal(lines[0], "╭────╮");
  assert.equal(lines[1], "│ hi │");
  // Left bar, the right bar at its absolute column, back to column 3, picture.
  assert.equal(lines[2], `│ \x1b[6G│\x1b[3G${kitty}`);
  assert.equal(lines[3], "│    │");
  assert.equal(lines[4], "│    │");
  assert.equal(lines[5], "╰────╯");
});

test("the default frame leaves the picture's rows bare, as regular mode needs", () => {
  const kitty = "\x1b_Ga=T,f=100,C=1,c=2,r=3,i=7;QUJD\x1b\\";
  const lines = new Framed(child([kitty, ""]), { style: "frame", paint: (t) => t }).render(10);

  assert.equal(lines[1], kitty, "the anchor line is untouched");
  assert.equal(lines[2], "", "the placeholder stays empty so pi-tui counts the image");
});

test("content wider than the inner width is clipped, not allowed to break the frame", () => {
  const lines = new Framed(child(["0123456789"]), { style: "frame", paint: (t) => t }).render(8);
  assert.equal(lines[1]?.startsWith("│ 0"), true);
  assert.equal(lines[1]?.endsWith("│"), true);
  assert.equal(visibleWidth(lines[1] ?? ""), 8);
});

test("an image line and the blank rows under it pass through untouched", () => {
  // pi-tui counts a kitty image's rows by walking forward while the following
  // lines are empty. Padding them (what the frame does to every text row) made
  // it think the image was one row tall, so the next redraw cleared it.
  const kitty = "\x1b_Ga=T,f=100,C=1,c=2,r=3,i=7;QUJD\x1b\\";
  const lines = new Framed(child(["caption", kitty, "", ""]), plain).render(10);

  assert.equal(lines[1], " caption ");
  assert.equal(lines[2], kitty, "the escape sequence is not shifted or padded");
  assert.equal(lines[3], "");
  assert.equal(lines[4], "");
  assert.equal(visibleWidth(lines[3] ?? ""), 0, "a placeholder row must stay empty");
});

test("an iTerm2 image line is not truncated, even though its payload counts as width", () => {
  // iTerm2 carries the whole image in one OSC sequence; `visibleWidth` counts
  // the base64 as text, so a frame that clips rows would drop the picture.
  const payload = "A".repeat(400);
  const iterm = `\x1b]1337;File=inline=1:${payload}\x07`;
  const lines = new Framed(child([iterm]), { style: "frame", paint: (t) => t }).render(10);

  assert.equal(lines[1], iterm);
});

test("a very narrow terminal leaves the content alone", () => {
  assert.deepEqual(new Framed(child(["hello"]), plain).render(4), ["hello"]);
});

test("nothing to render means no empty box", () => {
  assert.deepEqual(new Framed(child([]), plain).render(20), []);
});

test("mouse events are forwarded with the content's own coordinates", () => {
  let seen: TuiMouseEvent | undefined;
  const framed = new Framed(
    child(["hello"], (event) => {
      seen = event;
    }),
    plain,
  );

  framed.handleMouse?.({ type: "click", button: "right", x: 3, y: 1, width: 20, height: 5 } as TuiMouseEvent);
  assert.equal(seen?.x, 2, "the side column is not part of the content");
  assert.equal(seen?.y, 0, "the top rule belongs to the frame");
  assert.equal(seen?.width, 18);
  assert.equal(seen?.height, 3);

  seen = undefined;
  framed.handleMouse?.({ type: "click", button: "right", x: 3, y: 0, width: 20, height: 5 } as TuiMouseEvent);
  assert.equal(seen, undefined, "a click on the frame itself is not sent to the content");
});
