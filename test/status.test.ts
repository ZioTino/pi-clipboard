import { test } from "node:test";
import assert from "node:assert/strict";

/**
 * Short-lived feedback must not enter the transcript.
 *
 * `ctx.ui.notify(message, "info")` is routed by pi to `showStatus`, which
 * appends a permanent child to the chat container. "Removed [Image #1]." was
 * therefore still on screen hours later, once per removal (reported). The
 * footer slot (`setStatus`) replaces its own content instead of accumulating.
 *
 * These drive the real extension factory with a fake `ctx.ui` that records
 * both surfaces separately, which is the only way to see the difference.
 */

// The extension warns on session_start when the terminal cannot draw images.
// Pin an image-capable protocol so the assertion about the quiet paste does not
// depend on the machine running the tests (GitHub's runner has no terminal).
process.env.PI_IMAGE_PROTOCOL = "kitty";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==",
  "base64",
);

interface Harness {
  chatLog: string[];
  footer: Map<string, string>;
  ctx: any;
  commands: Map<string, any>;
  start: () => Promise<void>;
  paste: () => Promise<void>;
}

function harness(): Harness {
  const events = new Map();
  const commands = new Map();
  const chatLog: string[] = [];
  const footer = new Map<string, string>();
  let editorText = "";

  const ctx = {
    mode: "tui",
    hasUI: true,
    cwd: "/tmp",
    model: { name: "test", input: ["text", "image"] },
    ui: {
      // pi routes info notifications to its chat-log status line.
      notify: (message: string, type: string) => {
        if (type === "info") chatLog.push(message);
      },
      setStatus: (key: string, value: string | undefined) =>
        value === undefined ? footer.delete(key) : footer.set(key, value),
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
    registerCommand: (name: string, def: unknown) => commands.set(name, def),
    registerShortcut: () => {},
    on: (event: string, handler: unknown) => events.set(event, handler),
    appendEntry: () => {},
  };

  const image = { bytes: new Uint8Array(PNG), mimeType: "image/png", source: "windows-bridge" as const };
  const read = async () => ({ kind: "image" as const, image });
  const windows = {
    paste: async () => ({ kind: "image" as const, image }),
    history: async () => [],
    historyPick: async () => null,
    setMirror: async () => true,
    warm: async () => {},
    host: () => "compiled" as const,
    dispose: () => {},
  };

  return {
    chatLog,
    footer,
    ctx,
    commands,
    async start() {
      const { default: factory } = await import("../src/index.ts");
      factory(pi as any, { windows: windows as any, read, environment: { platform: "linux", env: {} } });
      await (events.get("session_start") as any)({ type: "session_start", reason: "startup" }, ctx);
    },
    async paste() {
      await commands.get("paste").handler("", ctx);
    },
  };
}

test("a removal reports in the footer, not in the chat transcript", async () => {
  const h = harness();
  await h.start();
  await h.paste();
  assert.equal(h.chatLog.length, 0, "a paste must not write to the chat log");

  await h.commands.get("paste-remove").handler("1", h.ctx);
  assert.deepEqual(h.chatLog, [], "removing must not leave a line in the transcript");
  assert.match(h.footer.get("pi-clipboard") ?? "", /removed/i);
});

test("the paste status replaces a previous removal message", async () => {
  // The bug was "Removed [Image #1]" still showing after pasting something
  // else: the footer has to describe the latest action only.
  const h = harness();
  await h.start();
  await h.paste();
  await h.commands.get("paste-remove").handler("1", h.ctx);
  assert.match(h.footer.get("pi-clipboard") ?? "", /removed/i);

  await h.paste();
  const status = h.footer.get("pi-clipboard") ?? "";
  assert.match(status, /pasted/i);
  assert.doesNotMatch(status, /removed/i);
});

test("a removal message clears itself", async () => {
  const h = harness();
  await h.start();
  await h.paste();
  await h.commands.get("paste-remove").handler("1", h.ctx);
  assert.ok(h.footer.get("pi-clipboard"));
  await new Promise((resolve) => setTimeout(resolve, 2_700));
  assert.equal(h.footer.get("pi-clipboard"), undefined);
});

test("removing the last image still confirms, despite the queue emptying", async () => {
  // Removing the last image empties the queue, and the preview widget clears
  // the status when it goes away. The confirmation is written after that
  // refresh on purpose, so the user still sees that the removal happened.
  const h = harness();
  await h.start();
  await h.paste();
  assert.ok(h.footer.get("pi-clipboard"));
  await h.commands.get("paste-remove").handler("1", h.ctx);
  assert.equal(h.footer.get("pi-clipboard"), "removed [Image #1]");
});
