import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SENT_PREVIEW_ENTRY } from "../src/preview.ts";
import { extensionVersion } from "../src/index.ts";

/**
 * The transcript entry is appended on the first `before_provider_request`, not
 * in the `input` hook.
 *
 * pi's `input` transform runs before the user's message exists, so an entry
 * appended there sits *above* the message as a second block. `turn_start` is
 * still too early (measured: the caption landed above the message); by the
 * provider request the message is in the chat, so the attachment lands directly
 * under it — the "one visual turn" the user asked for.
 */

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

interface Harness {
  editorText: () => string;
  paste: () => Promise<void>;
  input: (text: string) => Promise<unknown>;
  turnStart: () => void;
  appended: Array<{ type: string; data: unknown }>;
}

async function harness(): Promise<Harness> {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-clipboard-order-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(join(agentDir, "pi-clipboard.json"), JSON.stringify({ preview: true }));

  const commands = new Map<string, any>();
  const events = new Map<string, (...args: any[]) => any>();
  const appended: Array<{ type: string; data: unknown }> = [];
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
      pasteToEditor: (text: string) => {
        editorText += text;
      },
      setEditorText: (text: string) => {
        editorText = text;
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
    registerToolRenderer: () => {},
    on: (event: string, handler: (...args: any[]) => any) => events.set(event, handler),
    appendEntry: (type: string, data: unknown) => appended.push({ type, data }),
  };

  const image = { bytes: new Uint8Array(PNG), mimeType: "image/png", source: "wl-paste" as const };
  const { default: factory } = await import("../src/index.ts");
  factory(pi as any, {
    read: async () => ({ kind: "image" as const, image }),
    environment: { platform: "linux", env: {} },
    windows: undefined,
  });
  await events.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);

  return {
    editorText: () => editorText,
    paste: async () => commands.get("paste").handler("", ctx),
    input: async (text: string) => events.get("input")!({ type: "input", text, source: "user" }),
    turnStart: () => void events.get("before_provider_request")!({ type: "before_provider_request" }, ctx),
    appended,
  };
}

test("the doctor can report the code that is actually loaded", () => {
  // A session started before a change keeps the old module until `/reload`;
  // the version in `/clipboard-doctor` is how the user tells.
  assert.match(extensionVersion(), /^\d+\.\d+\.\d+$/);
});

test("the attachment is recorded at submit but appended only once the message exists", async () => {
  const h = await harness();
  await h.paste();

  const draft = h.editorText();
  const marker = draft.trim();
  assert.equal(marker, "[Image #1]");

  const result = (await h.input(`${marker} hello`)) as { action: string; images?: unknown[] };
  assert.equal(result.action, "transform", "the image still goes into the message");
  assert.equal(result.images?.length, 1);
  assert.equal(h.appended.length, 0, "nothing is appended above the user's message");

  h.turnStart();
  assert.equal(h.appended.length, 1);
  const entry = h.appended[0]!;
  assert.equal(entry.type, SENT_PREVIEW_ENTRY);
  assert.equal((entry.data as { images: unknown[] }).images.length, 1);

  // Later requests of the same run (after tool calls) must not duplicate it.
  h.turnStart();
  assert.equal(h.appended.length, 1);
});

test("preview=false sends the image without a transcript entry", async () => {
  // A separate harness with the setting off; the image must still attach.
  const agentDir = mkdtempSync(join(tmpdir(), "pi-clipboard-order-off-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  writeFileSync(join(agentDir, "pi-clipboard.json"), JSON.stringify({ preview: false }));

  const commands = new Map<string, any>();
  const events = new Map<string, (...args: any[]) => any>();
  const appended: unknown[] = [];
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
      pasteToEditor: (text: string) => {
        editorText += text;
      },
      setEditorText: (text: string) => {
        editorText = text;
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
    registerToolRenderer: () => {},
    on: (event: string, handler: (...args: any[]) => any) => events.set(event, handler),
    appendEntry: (...args: unknown[]) => appended.push(args),
  };
  const image = { bytes: new Uint8Array(PNG), mimeType: "image/png", source: "wl-paste" as const };
  const { default: factory } = await import("../src/index.ts");
  factory(pi as any, {
    read: async () => ({ kind: "image" as const, image }),
    environment: { platform: "linux", env: {} },
    windows: undefined,
  });
  await events.get("session_start")!({ type: "session_start", reason: "startup" }, ctx);
  await commands.get("paste").handler("", ctx);

  const marker = editorText.trim();
  const result = (await events.get("input")!({ type: "input", text: `${marker} hi`, source: "user" })) as {
    images?: unknown[];
  };
  events.get("before_provider_request")!({ type: "before_provider_request" }, ctx);

  assert.equal(result.images?.length, 1, "the image is still attached to the message");
  assert.deepEqual(appended, [], "no transcript entry when preview is off");
});
