import { test } from "node:test";
import assert from "node:assert/strict";

import { pickTextType, readClipboard } from "../src/clipboard.ts";
import type { RunClipboardCommand } from "../src/clipboard.ts";

/**
 * Native Wayland behaviour (no WSL, no XWayland), driven through the runner
 * seam so no real clipboard is read.
 *
 * The regression these cover: a clipboard that offers only
 * `text/plain;charset=utf-8` — which is what several native Wayland toolkits
 * (COSMIC's among them) put on the selection — was read as *empty*, because the
 * code checked for the charset type but then asked `wl-paste` for a bare
 * `text/plain`. `wl-paste` answers only the types that were advertised, so the
 * keypress did nothing at all.
 */

const linuxWayland = { platform: "linux" as const, env: { WAYLAND_DISPLAY: "wayland-0" } };

function result(code: number, stdout = "", stderr = "") {
  return {
    code,
    stdout: Buffer.from(stdout),
    stderr,
    missing: false,
    timedOut: false,
  };
}

const missing = {
  code: null,
  stdout: Buffer.alloc(0),
  stderr: "",
  missing: true,
  timedOut: false,
};

/** A runner that records every command and answers from a type table. */
function scriptedRunner(
  types: string[],
  bodies: Record<string, string | { code: number; stderr: string }>,
): { run: RunClipboardCommand; calls: string[][] } {
  const calls: string[][] = [];
  const run: RunClipboardCommand = async (command, args) => {
    calls.push([command, ...args]);
    if (args[0] === "--list-types") return result(0, types.join("\n"));
    if (args[0] === "--type") {
      const type = args[1] ?? "";
      const body = bodies[type];
      if (body === undefined) return result(1, "", `Clipboard content is not available as requested type "${type}"`);
      if (typeof body !== "string") return result(body.code, "", body.stderr);
      return result(0, body);
    }
    if (args[0] === "--no-newline" && args[1] === "--type") {
      const type = args[2] ?? "";
      const body = bodies[type];
      if (body === undefined) return result(1, "", `Clipboard content is not available as requested type "${type}"`);
      if (typeof body !== "string") return result(body.code, "", body.stderr);
      return result(0, body);
    }
    return missing;
  };
  return { run, calls };
}

test("a Wayland clipboard offering only text/plain;charset=utf-8 pastes its text", async () => {
  const { run, calls } = scriptedRunner(["text/plain;charset=utf-8"], {
    "text/plain;charset=utf-8": "only charset text",
  });

  const payload = await readClipboard({ environment: linuxWayland, run });

  assert.deepEqual(payload, { kind: "text", text: "only charset text" });
  // The request must name the advertised type. Asking for bare `text/plain`
  // is what made this clipboard look empty.
  assert.ok(
    calls.some((call) => call[0] === "wl-paste" && call.includes("text/plain;charset=utf-8")),
    "reads the type that was actually advertised",
  );
  assert.ok(
    !calls.some((call) => call[0] === "wl-paste" && call[call.length - 1] === "text/plain"),
    "never asks for a bare text/plain the clipboard does not offer",
  );
});

test("X11-era UTF8_STRING is requested by its own name", async () => {
  const { run, calls } = scriptedRunner(["UTF8_STRING"], { UTF8_STRING: "legacy text" });

  const payload = await readClipboard({ environment: linuxWayland, run });

  assert.deepEqual(payload, { kind: "text", text: "legacy text" });
  assert.ok(calls.some((call) => call[call.length - 1] === "UTF8_STRING"));
});

test("an image format pi cannot attach falls back to the clipboard's text", async () => {
  // Copying an SVG out of a browser advertises image/svg+xml next to text/plain.
  // Failing to normalise the SVG must not turn the paste into a no-op.
  const { run } = scriptedRunner(["image/svg+xml", "text/plain"], {
    "image/svg+xml": "<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
    "text/plain": "fallback text",
  });

  const payload = await readClipboard({ environment: linuxWayland, run });

  assert.deepEqual(payload, { kind: "text", text: "fallback text" });
});

test("a Wayland connection failure is reported, not mistaken for an empty clipboard", async () => {
  const run: RunClipboardCommand = async (command, args) => {
    if (command === "wl-paste" && args[0] === "--list-types") {
      return result(1, "", "Failed to connect to a Wayland server: No such file or directory");
    }
    return missing;
  };

  await assert.rejects(
    readClipboard({ environment: linuxWayland, run, native: false }),
    /Could not read the Wayland clipboard.*Failed to connect to a Wayland server/s,
  );
});

test("the uri-list read uses the injected runner", async () => {
  // If the uri-list branch reaches for the module-level runner, it reads the
  // real display. Point WAYLAND_DISPLAY at a socket that cannot exist so that
  // mistake fails deterministically instead of depending on the machine's
  // clipboard.
  const saved = process.env.WAYLAND_DISPLAY;
  process.env.WAYLAND_DISPLAY = "wayland-does-not-exist-9999";
  try {
    const { run } = scriptedRunner(["text/uri-list"], { "text/uri-list": "file:///tmp/shot.png\r\n" });
    const payload = await readClipboard({ environment: linuxWayland, run });
    assert.deepEqual(payload, { kind: "files", paths: ["/tmp/shot.png"] });
  } finally {
    if (saved === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = saved;
  }
});

test("pickTextType prefers the plain type and accepts a parameterised variant", () => {
  assert.equal(pickTextType(["text/plain", "text/plain;charset=utf-8"]), "text/plain");
  assert.equal(pickTextType(["text/plain;charset=utf-8"]), "text/plain;charset=utf-8");
  assert.equal(pickTextType(["TEXT", "UTF8_STRING"]), "UTF8_STRING");
  assert.equal(pickTextType(["text/plain;charset=iso-8859-1"]), "text/plain;charset=iso-8859-1");
  assert.equal(pickTextType(["image/png"]), null);
});

// ── The fallback paste key ─────────────────────────────────────────────────

test("ctrl+v is recognised in both terminal encodings", async () => {
  const { isCtrlV } = await import("../src/index.ts");
  assert.equal(isCtrlV("\u0016"), true, "legacy control byte");
  assert.equal(isCtrlV("\u001b[118;5u"), true, "kitty protocol");
  assert.equal(isCtrlV("\u001b[27;5;118~"), true, "xterm modifyOtherKeys");
  assert.equal(isCtrlV("\u001bv"), false);
  assert.equal(isCtrlV("v"), false);
});

test("alt+v is recognised, because the hint promises it on every platform", async () => {
  const { isAltV } = await import("../src/index.ts");
  assert.equal(isAltV("\u001bv"), true, "legacy ESC v");
  assert.equal(isAltV("\u001b[118;3u"), true, "kitty protocol, modifier 3 = alt");
  assert.equal(isAltV("\u001b[27;3;118~"), true, "xterm modifyOtherKeys");
  assert.equal(isAltV("\u0016"), false);
});
