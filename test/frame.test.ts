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

  assert.deepEqual(lines, ["─".repeat(10), " hello    ", "─".repeat(10)]);
  assert.equal(lines[1]?.length, 10, "the content row is exactly the available width");
});

test("a frame draws rounded corners and side bars", () => {
  const lines = new Framed(child(["hello", "hi"]), { style: "frame", paint: (t) => t }).render(9);

  assert.deepEqual(lines, ["╭───────╮", "│ hello │", "│ hi    │", "╰───────╯"]);
});

test("content wider than the inner width is clipped, not allowed to break the frame", () => {
  const lines = new Framed(child(["0123456789"]), { style: "frame", paint: (t) => t }).render(8);
  assert.equal(lines[1]?.startsWith("│ 0"), true);
  assert.equal(lines[1]?.endsWith("│"), true);
  assert.equal(visibleWidth(lines[1] ?? ""), 8);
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
