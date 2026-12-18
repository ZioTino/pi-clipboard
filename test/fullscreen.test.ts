import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { setCapabilities } from "@earendil-works/pi-tui";

import { isFullscreenMode, modeFromArgv } from "../src/pi-mode.ts";
import { SENT_PREVIEW_ENTRY, renderSentPreview } from "../src/preview.ts";

/**
 * Fullscreen (alt-screen) is detected because it decides how the entry is
 * framed: its renderer paints text rows first and image rows last, so the edge
 * may close around the picture there, while regular mode must leave the
 * picture's rows bare. The picture itself is drawn in both modes.
 *
 * Detection has no extension API to call, so it mirrors pi: `--tui-mode` wins
 * over `settings.json`, project settings win over global, default fullscreen.
 */

// The edge's shape comes from pi-tidy's settings in pi's settings.json. Pin it
// to "frame" for the user surface, or a machine without those settings renders
// a rail and the frame assertion below fails (that is what CI hit).
const frameAgentDir = mkdtempSync(join(tmpdir(), "pi-clipboard-fullscreen-"));
writeFileSync(join(frameAgentDir, "settings.json"), JSON.stringify({ tidy: { style: "rail", userMessageStyle: "frame" } }));
process.env.PI_CODING_AGENT_DIR = frameAgentDir;

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const ENTRY = { images: [{ data: PNG, mimeType: "image/png", width: 10, height: 20 }] };
const theme = { fg: (_color: string, text: string) => text, bg: (_color: string, text: string) => text };

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "pi-clipboard-mode-"));
}

function agentSettings(mode?: string): string {
  const directory = scratch();
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "settings.json"), JSON.stringify(mode ? { tuiMode: mode } : {}));
  return join(directory, "settings.json");
}

// ── detection ──────────────────────────────────────────────────────────────

test("the command line wins and pi's default is fullscreen", () => {
  assert.equal(modeFromArgv(["pi"]), undefined);
  assert.equal(modeFromArgv(["pi", "--tui-mode", "regular"]), "regular");
  assert.equal(modeFromArgv(["pi", "--tui-mode", "fullscreen"]), "fullscreen");
  assert.equal(modeFromArgv(["pi", "--tui-mode=regular"]), "regular");
  assert.equal(modeFromArgv(["pi", "--tui-mode", "regular", "--tui-mode", "fullscreen"]), "fullscreen");
});

test("settings.json decides when the flag is absent, and the default is fullscreen", () => {
  const fullscreen = agentSettings("fullscreen");
  const regular = agentSettings("regular");
  const empty = agentSettings();

  assert.equal(isFullscreenMode({ argv: ["pi"], settingsPath: fullscreen, cwd: scratch() }), true);
  assert.equal(isFullscreenMode({ argv: ["pi"], settingsPath: regular, cwd: scratch() }), false);
  assert.equal(isFullscreenMode({ argv: ["pi"], settingsPath: empty, cwd: scratch() }), true);
  assert.equal(isFullscreenMode({ argv: ["pi"], settingsPath: join(scratch(), "absent.json"), cwd: scratch() }), true);
});

test("a project settings file overrides the global one", () => {
  const global = agentSettings("fullscreen");
  const cwd = scratch();
  mkdirSync(join(cwd, ".pi"), { recursive: true });
  writeFileSync(join(cwd, ".pi", "settings.json"), JSON.stringify({ tuiMode: "regular" }));

  assert.equal(isFullscreenMode({ argv: ["pi"], settingsPath: global, cwd }), false);
  assert.equal(
    isFullscreenMode({ argv: ["pi", "--tui-mode", "fullscreen"], settingsPath: global, cwd }),
    true,
    "the flag still wins over both files",
  );
});

// ── the entry ──────────────────────────────────────────────────────────────

test("without pictures the entry is its caption, with no image escape", () => {
  const component = renderSentPreview(ENTRY, theme, { inline: false, frame: true });
  const rendered = (component?.render(60) ?? []).join("\n");

  assert.match(rendered, /\[image · 10×20\]/);
  assert.doesNotMatch(rendered, /\x1b_G/);
});

test("with pictures the entry draws the image under its caption, in a frame", () => {
  setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
  const component = renderSentPreview(ENTRY, theme, { inline: true, frame: true });
  const rendered = (component?.render(60) ?? []).join("\n");

  assert.match(rendered, /\x1b_G/);
  assert.match(rendered, /\[image · 10×20\]/, "the caption stays above the picture");
  assert.match(rendered, /╭/, "the entry is framed");
});

test("the entry has no second heading", () => {
  const rendered = (renderSentPreview(ENTRY, theme, { inline: false })?.render(60) ?? []).join("\n");
  assert.doesNotMatch(rendered, /Attached/);
});

test("two sent images are tiled side by side, not stacked", () => {
  setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
  const two = { images: [ENTRY.images[0]!, { ...ENTRY.images[0]!, width: 20, height: 20 }] };
  const lines = renderSentPreview(two, theme, { inline: true, frame: true })?.render(80) ?? [];
  const text = lines.join("\n");

  // Both captions on one row, both image escapes on the next.
  const captionRow = lines.findIndex((line) => line.includes("[image · 10×20]") && line.includes("[image · 20×20]"));
  assert.ok(captionRow >= 0, "captions share a row");
  const anchors = lines[captionRow + 1] ?? "";
  assert.equal(anchors.split("\x1b_G").length - 1, 2, "both pictures anchor on one row");
  assert.match(text, /\[image · 10×20\]/);
  assert.match(text, /\[image · 20×20\]/);
});

// ── the extension wiring ───────────────────────────────────────────────────

interface EntryHarness {
  render: (theme: unknown) => readonly string[];
}

/** Run the real factory and call the transcript entry renderer it registered. */
async function entryRenderer(mode: "regular" | "fullscreen"): Promise<EntryHarness> {
  const agentDir = scratch();
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ tuiMode: mode }));
  writeFileSync(join(agentDir, "pi-clipboard.json"), "{}");
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const renderers = new Map<string, (...args: any[]) => any>();
  const events = new Map<string, (...args: any[]) => any>();
  const pi = {
    registerEntryRenderer: (type: string, renderer: (...args: any[]) => any) => renderers.set(type, renderer),
    registerCommand: () => {},
    registerShortcut: () => {},
    registerToolRenderer: () => {},
    on: (event: string, handler: (...args: any[]) => any) => events.set(event, handler),
    appendEntry: () => {},
  };
  const { default: factory } = await import("../src/index.ts");
  factory(pi as any, {
    read: async () => null,
    environment: { platform: "linux", env: {} },
    windows: undefined,
  });

  const ctx = {
    mode: "tui",
    hasUI: true,
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      pasteToEditor: () => {},
      setEditorText: () => {},
      getEditorText: () => "",
      onTerminalInput: () => () => {},
      getEditorComponent: () => undefined,
      setEditorComponent: () => {},
    },
  };
  await (events.get("session_start") as any)({ type: "session_start", reason: "startup" }, ctx);

  return {
    render: (entryTheme) => {
      const renderer = renderers.get(SENT_PREVIEW_ENTRY);
      assert.ok(renderer, "the entry renderer is registered");
      const component = renderer({ data: ENTRY }, { expanded: false }, entryTheme);
      return component?.render(60) ?? [];
    },
  };
}

test("the entry renderer draws the picture in both modes, with its caption", async () => {
  setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });

  const fullscreen = await entryRenderer("fullscreen");
  const inFullscreen = fullscreen.render(theme).join("\n");
  assert.match(inFullscreen, /\x1b_G/);
  assert.match(inFullscreen, /\[image · 10×20\]/, "the caption stays above the picture");

  const regular = await entryRenderer("regular");
  const inRegular = regular.render(theme).join("\n");
  assert.match(inRegular, /\x1b_G/);
  assert.match(inRegular, /\[image · 10×20\]/);
});
