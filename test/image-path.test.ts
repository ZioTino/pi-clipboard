import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { imageFromPastedPath, pastedImagePath } from "../src/clipboard.ts";

/**
 * A clipboard that copies the *path* of an image instead of its pixels.
 *
 * Measured with COSMIC's image viewer: `Ctrl+Shift+C` puts
 * `/home/…/Downloads/shot.jpeg` on the clipboard as text, while other actions
 * copy the bitmap. Inserting that path into the prompt is a correct reading of
 * the clipboard but not what the user meant by pressing paste on a picture, so
 * the text branch now offers one absolute path to an existing image file to the
 * image attachment path.
 *
 * The rules are deliberately narrow — a path-shaped sentence must still paste
 * as text — so most of these tests are about what is *rejected*.
 */

const PNG_1x1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "pi-clipboard-path-"));
}

function writePng(directory: string, name = "shot.png"): string {
  const path = join(directory, name);
  writeFileSync(path, PNG_1x1);
  return path;
}

// ── what counts as a path ──────────────────────────────────────────────────

test("a plain absolute path is taken as-is", () => {
  assert.equal(pastedImagePath("/home/me/Downloads/a.jpeg"), "/home/me/Downloads/a.jpeg");
  assert.equal(pastedImagePath("  /tmp/a.png\n"), "/tmp/a.png", "surrounding whitespace is not a path");
});

test("a quoted copy from a shell is unwrapped", () => {
  assert.equal(pastedImagePath('"/home/me/with space.png"'), "/home/me/with space.png");
  assert.equal(pastedImagePath("'/tmp/a.png'"), "/tmp/a.png");
});

test("a file:// URI and a leading ~ are resolved", () => {
  assert.equal(pastedImagePath("file:///tmp/a%20b.png"), "/tmp/a b.png");
  assert.equal(pastedImagePath("~/Pictures/a.png"), join(homedir(), "Pictures/a.png"));
});

test("prose, relative paths, and multi-line text stay text", () => {
  for (const text of [
    "",
    "   ",
    "look at /tmp/a.png please",
    "a.png",
    "./a.png",
    "/tmp/a.png\n/tmp/b.png",
    "/tmp/a\0.png",
    "x".repeat(5_000),
  ]) {
    assert.equal(pastedImagePath(text), null, `text: ${JSON.stringify(text.slice(0, 40))}`);
  }
});

// ── what counts as an image ────────────────────────────────────────────────

test("a path to a real image becomes an image payload", async () => {
  const path = writePng(scratch());

  const payload = await imageFromPastedPath(path);

  assert.equal(payload?.kind, "image");
  assert.equal(payload?.kind === "image" && payload.image.mimeType, "image/png");
  assert.equal(payload?.kind === "image" && payload.image.source, "file-path");
  assert.equal(payload?.kind === "image" && payload.image.bytes.length, PNG_1x1.length);
});

test("a path that is not an image, or does not exist, is left alone", async () => {
  const directory = scratch();
  const text = join(directory, "notes.txt");
  writeFileSync(text, "not an image");

  assert.equal(await imageFromPastedPath(text), null);
  assert.equal(await imageFromPastedPath(join(directory, "missing.png")), null);
  assert.equal(await imageFromPastedPath(directory), null, "a directory is not an image");
  // A UNC/remote file URI is a path, but not a local file this machine can read.
  assert.equal(await imageFromPastedPath("file://remote-host/a.png"), null);
  assert.equal(await imageFromPastedPath(""), null);
});

// ── the paste branch ───────────────────────────────────────────────────────

interface Harness {
  editorText: () => string;
  paste: () => Promise<void>;
}

/**
 * Drive the extension factory with a fake clipboard and UI.
 *
 * `PI_CODING_AGENT_DIR` is pointed at a scratch directory so the test user's
 * real `pi-clipboard.json` cannot change the outcome, and the two settings that
 * matter are written explicitly.
 */
async function harness(text: string, settings: Record<string, boolean> = {}): Promise<Harness> {
  const agentDir = scratch();
  writeFileSync(join(agentDir, "pi-clipboard.json"), JSON.stringify(settings));
  // Left set for the rest of this file, because a settings read happens on the
  // paste, not on the import: restoring it when `harness` returned would make
  // the next test read the developer's real settings file. Each harness call
  // overwrites it with its own scratch directory.
  process.env.PI_CODING_AGENT_DIR = agentDir;

  const events = new Map();
  const commands = new Map();
  let editorText = "";
  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: "/tmp",
    model: { name: "test", input: ["text", "image"] },
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWidget: () => {},
      pasteToEditor: (value: string) => {
        editorText += value;
      },
      setEditorText: (value: string) => {
        editorText = value;
      },
      getEditorText: () => editorText,
      onTerminalInput: () => () => {},
      getEditorComponent: () => undefined,
      setEditorComponent: () => {},
    },
  };
  const pi = {
    registerEntryRenderer: () => {},
    registerCommand: (name: string, definition: unknown) => commands.set(name, definition),
    registerShortcut: () => {},
    on: (event: string, handler: unknown) => events.set(event, handler),
    appendEntry: () => {},
  };
  const { default: factory } = await import("../src/index.ts");
  factory(pi as any, {
    read: async () => ({ kind: "text" as const, text }),
    environment: { platform: "linux", env: {} },
    windows: undefined,
  });
  await (events.get("session_start") as any)({ type: "session_start", reason: "startup" }, ctx);
  return {
    editorText: () => editorText,
    paste: async () => commands.get("paste").handler("", ctx),
  };
}

test("pasting the path of an image attaches the image, not the path", async () => {
  const path = writePng(scratch());
  const h = await harness(path);

  await h.paste();

  const text = h.editorText();
  assert.match(text, /\[Image #1\]/);
  assert.doesNotMatch(text, /shot\.png/, "the raw path must not reach the prompt");
});

test("pasting a non-image path still pastes the path", async () => {
  const path = join(scratch(), "notes.txt");
  writeFileSync(path, "text");
  const h = await harness(path);

  await h.paste();

  assert.equal(h.editorText(), path);
});

test("attachImagePaths=false restores the plain text paste", async () => {
  const path = writePng(scratch());
  const h = await harness(path, { attachImagePaths: false });

  await h.paste();

  assert.equal(h.editorText(), path);
});

test("attachImages=false keeps the path even when attachImagePaths is on", async () => {
  // attachImages=false means "I want pi's behaviour, a temp file path": the
  // path is already on the clipboard, so there is nothing to convert.
  const path = writePng(scratch());
  const h = await harness(path, { attachImages: false });

  await h.paste();

  assert.equal(h.editorText(), path);
});
