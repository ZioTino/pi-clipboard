import { test } from "node:test";
import assert from "node:assert/strict";

import { decodeResponse, ClipboardDaemonError, toWindowsPath } from "../src/daemon.ts";
import { parseHistoryResponse, parsePasteResponse } from "../src/windows-bridge.ts";
import { readPngSize, sniffImage, normaliseClipboardImage } from "../src/image-format.ts";
import { parseUriList, fileUriToPath } from "../src/clipboard.ts";

const b64 = (value: string | Uint8Array) =>
  Buffer.from(value as string).toString("base64");

test("OK responses decode their base64 payload", () => {
  assert.equal(decodeResponse(`OK ${b64("hello")}`), "hello");
  // Payloads may contain a space, a newline, or be empty; the prefix is split
  // only at the first space.
  assert.equal(decodeResponse(`OK ${b64("a b\nc")}`), "a b\nc");
  assert.equal(decodeResponse(`OK ${b64("")}`), "");
});

test("NONE means an empty clipboard, not an error", () => {
  // "NONE" must decode to the empty string: every caller treats a falsy
  // payload as nothing-to-paste, and returning the literal would paste the
  // word NONE into the draft.
  assert.equal(decodeResponse("NONE"), "");
  assert.equal(decodeResponse("NONE "), "");
});

test("ERR and UNAVAILABLE throw with the decoded detail", () => {
  assert.throws(() => decodeResponse(`ERR ${b64("boom")}`), (error: unknown) => {
    assert.ok(error instanceof ClipboardDaemonError);
    assert.match(error.message, /boom/);
    return true;
  });
  assert.throws(() => decodeResponse(`UNAVAILABLE ${b64("no WinRT")}`), /no WinRT/);
});

test("PONG survives verbatim", () => {
  assert.equal(decodeResponse("PONG"), "PONG");
});

test("PASTE responses split on the first space only", () => {
  // Text that itself starts with "image " must not be mistaken for an image.
  const text = parsePasteResponse("text image 12 is not an image");
  assert.deepEqual(text, { kind: "text", text: "image 12 is not an image" });

  const files = parsePasteResponse("files /a.png\n/b.png");
  assert.deepEqual(files, { kind: "files", paths: ["/a.png", "/b.png"] });

  assert.equal(parsePasteResponse(""), null);
  assert.equal(parsePasteResponse("text "), null);
  assert.equal(parsePasteResponse("files \n\n"), null);
});

test("an image response with undecodable bytes is rejected", () => {
  // Base64 of "not an image".
  assert.equal(parsePasteResponse(`image ${b64("not an image")}`), null);
});

test("an image response carries the clipboard source", () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const payload = parsePasteResponse(`image ${png}`);
  assert.ok(payload && payload.kind === "image");
  assert.equal(payload.image.mimeType, "image/png");
  assert.equal(payload.image.source, "windows-bridge");
});

test("history parsing keeps good entries and skips malformed ones", () => {
  const entries = parseHistoryResponse(
    JSON.stringify([
      { kind: "image", preview: "" },
      { kind: "text", preview: "hello" },
      null,
      { kind: "weird" },
      "nonsense",
      { kind: "text", preview: "after the junk" },
    ]),
  );
  // The `index` is the position in the daemon's array, not in the filtered
  // result: the picker sends it back to HISTORYPICK, so renumbering would
  // restore a different entry than the one the user selected. The skipped
  // index 2 is the malformed null entry.
  assert.deepEqual(entries, [
    { index: 0, kind: "image", preview: "" },
    { index: 1, kind: "text", preview: "hello" },
    { index: 3, kind: "other", preview: "" },
    // A non-object entry is skipped, and the following entry keeps its own
    // array position so HISTORYPICK still addresses what the user saw.
    { index: 5, kind: "text", preview: "after the junk" },
  ]);
});

test("history parsing survives a non-JSON or non-array payload", () => {
  assert.deepEqual(parseHistoryResponse("not json"), []);
  assert.deepEqual(parseHistoryResponse('{"kind":"text"}'), []);
  assert.deepEqual(parseHistoryResponse(""), []);
});

test("image sniffing recognises the formats pi accepts", () => {
  const pngHeader = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.equal(sniffImage(pngHeader)?.mimeType, "image/png");
  assert.equal(sniffImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))?.mimeType, "image/jpeg");
  assert.equal(
    sniffImage(Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0, 0, 0, 0, 0]))?.mimeType,
    "image/gif",
  );
  assert.equal(
    sniffImage(
      Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
    )?.mimeType,
    "image/webp",
  );
  assert.equal(sniffImage(Uint8Array.from([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]))?.mimeType, "image/bmp");
  assert.equal(sniffImage(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), null);
});

test("a BMP is marked for conversion, a PNG is not", () => {
  const png = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
  assert.deepEqual(normaliseClipboardImage(png), { mimeType: "image/png", needsConversion: false });
  const bmp = Uint8Array.from([0x42, 0x4d, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.deepEqual(normaliseClipboardImage(bmp), { mimeType: "image/bmp", needsConversion: true });
});

test("an unsniffable payload falls back to a supported declared type only", () => {
  const unknown = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(normaliseClipboardImage(unknown, "image/png"), { mimeType: "image/png", needsConversion: false });
  // SVG and icon are images pi cannot render; accepting them would poison the
  // conversation, so they are refused.
  assert.equal(normaliseClipboardImage(unknown, "image/svg+xml"), null);
  assert.equal(normaliseClipboardImage(unknown, undefined), null);
});

test("PNG geometry comes from the IHDR, with no decoder", () => {
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  assert.deepEqual(readPngSize(png), { width: 1, height: 1 });
  assert.equal(readPngSize(Buffer.from([1, 2, 3])), null);
  // A PNG signature without a plausible IHDR is rejected rather than read at
  // an arbitrary offset.
  const bogus = Buffer.alloc(32);
  bogus[0] = 0x89;
  bogus[1] = 0x50;
  assert.equal(readPngSize(bogus), null);
});

test("URI lists become paths, and only for local files", () => {
  const body = [
    "file:///home/tino/shot.png",
    "file:///home/tino/a%20b.png",
    "https://example.com/not-a-file.png",
    "# a comment",
    "",
  ].join("\r\n");
  assert.deepEqual(parseUriList(body), ["/home/tino/shot.png", "/home/tino/a b.png"]);
});

test("file URIs decode, and a UNC host survives", () => {
  assert.equal(fileUriToPath("file:///tmp/a%20b.png"), "/tmp/a b.png");
  assert.equal(fileUriToPath("file://server/share/x.png"), "//server/share/x.png");
  assert.equal(fileUriToPath("https://example.com/x.png"), null);
  assert.equal(fileUriToPath("not a uri"), null);
});

test("the WSL path translation builds the Windows share path", () => {
  const original = process.env.WSL_DISTRO_NAME;
  try {
    process.env.WSL_DISTRO_NAME = "archlinux";
    if (process.platform === "linux") {
      assert.equal(
        toWindowsPath("/home/tino/projects/pi-clipboard/scripts/clipboard-daemon.ps1"),
        "\\\\wsl.localhost\\archlinux\\home\\tino\\projects\\pi-clipboard\\scripts\\clipboard-daemon.ps1",
      );
      assert.equal(toWindowsPath("/tmp/x.ps1"), "\\\\wsl.localhost\\archlinux\\tmp\\x.ps1");
    }
    delete process.env.WSL_DISTRO_NAME;
    if (process.platform === "linux") {
      assert.throws(() => toWindowsPath("/tmp/x.ps1"), /WSL_DISTRO_NAME/);
    }
  } finally {
    if (original === undefined) delete process.env.WSL_DISTRO_NAME;
    else process.env.WSL_DISTRO_NAME = original;
  }
});
