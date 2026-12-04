import { test } from "node:test";
import assert from "node:assert/strict";

import { readClipboard, readClipboardHistory, readHistoryEntry } from "../src/clipboard.ts";
import type { RunClipboardCommand } from "../src/clipboard.ts";
import type { ClipboardPayload } from "../src/types.ts";

/**
 * Routing tests for the reader.
 *
 * No PowerShell and no display: the Windows bridge is injected, which is the
 * seam that makes the WSL path testable at all. What is asserted here is the
 * decision, not the transport — "on WSL, an image on the Windows clipboard wins"
 * is the bug this package exists to fix, so it is a test rather than a comment.
 */

const PNG_1x1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

const wslEnv = { platform: "linux" as const, env: { WSL_DISTRO_NAME: "archlinux", WAYLAND_DISPLAY: "wayland-0", DISPLAY: ":0" } };

/**
 * A runner that reports every tool as missing.
 *
 * The Linux backends shell out to real programs that read the real clipboard, so
 * a test about routing must not let them run: without this, a browser holding a
 * URL on the X11 clipboard made the "no backend could answer" assertion fail.
 * Reporting ENOENT for everything is honest — it is what a machine with no
 * clipboard tools installed looks like.
 */
const noTools: RunClipboardCommand = async () => ({
  code: null,
  stdout: Buffer.alloc(0),
  stderr: "",
  missing: true,
  timedOut: false,
});

/**
 * A WSL plan whose Linux fallbacks cannot reach a real clipboard.
 *
 * `planBackends` appends wl-paste/xclip/xsel after the bridge, and those are
 * real programs on this machine reading the *real* clipboard — so a test that
 * only fails the bridge would still pass or fail depending on what some other
 * process had copied. Dropping the display variables leaves the CLI tools with
 * nothing to talk to, and the native helper refuses without a session, which
 * makes the routing under test the only variable. This was a real flake: the
 * suite failed only while a browser had a URL on the X11 clipboard.
 */
const wslNoLinuxClipboard = {
  platform: "linux" as const,
  env: { WSL_DISTRO_NAME: "archlinux" },
};

function bridge(payload: ClipboardPayload | null) {
  return {
    paste: async () => payload,
    history: async () => [{ index: 0, kind: "image" as const, preview: "" }],
    historyPick: async () => payload,
  };
}

test("on WSL an image on the Windows clipboard is returned as an image", async () => {
  // The whole point: WSLg exposes no image on the Linux side, so the bridge is
  // the only route and it must not be skipped in favour of wl-paste/xclip.
  const result = await readClipboard({
    environment: wslEnv,
    windows: bridge({
      kind: "image",
      image: { bytes: PNG_1x1, mimeType: "image/png", source: "windows-bridge" },
    }),
  });
  assert.equal(result?.kind, "image");
  assert.equal(result?.kind === "image" && result.image.bytes.length, PNG_1x1.length);
});

test("a bridge that answers empty falls through to the Linux backends", async () => {
  // A Linux app in WSL can own the selection. The bridge says "nothing", the
  // Linux tools get their turn, and with nothing installed and no display the
  // read ends as "clipboard is empty" rather than an error.
  const result = await readClipboard({ environment: wslNoLinuxClipboard, windows: bridge(null), run: noTools });
  assert.equal(result, null, "an answered-but-empty clipboard is null, not a throw");
});

test("text on the Windows clipboard is returned as text", async () => {
  const result = await readClipboard({ environment: wslEnv, windows: bridge({ kind: "text", text: "hello" }) });
  assert.deepEqual(result, { kind: "text", text: "hello" });
});

test("copied files come back as paths", async () => {
  const result = await readClipboard({
    environment: wslEnv,
    windows: bridge({ kind: "files", paths: ["C:\\shot.png"] }),
  });
  assert.deepEqual(result, { kind: "files", paths: ["C:\\shot.png"] });
});

test("a failing bridge is reported, not silently treated as an empty clipboard", async () => {
  // "Empty" and "broken" must be distinguishable: one is silent, the other has
  // to tell the user their interop is down.
  await assert.rejects(
    readClipboard({
      environment: wslNoLinuxClipboard,
      run: noTools,
      windows: {
        paste: async () => {
          throw new Error("interop socket gone");
        },
        history: async () => [],
        historyPick: async () => null,
      },
    }),
    /Could not read the Windows clipboard/,
  );
});

test("without a display and without WSL there is no backend, so it throws", async () => {
  await assert.rejects(
    readClipboard({ environment: { platform: "linux", env: {} }, run: noTools }),
    /Could not read/,
  );
});

test("history is empty when the bridge cannot provide it", async () => {
  assert.deepEqual(await readClipboardHistory({ environment: wslEnv }), []);
});

test("a missing history entry returns null", async () => {
  assert.equal(await readHistoryEntry(3, { environment: wslEnv }), null);
});

test("picking a history entry preserves its source", async () => {
  const result = await readHistoryEntry(0, {
    environment: wslEnv,
    windows: {
      paste: async () => null,
      history: async () => [],
      historyPick: async () => ({
        kind: "image",
        image: { bytes: PNG_1x1, mimeType: "image/png", source: "windows-history" },
      }),
    },
  });
  assert.equal(result?.kind, "image");
  assert.equal(result?.kind === "image" && result.image.source, "windows-history");
});
