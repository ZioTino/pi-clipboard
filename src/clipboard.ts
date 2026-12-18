/**
 * The clipboard readers.
 *
 * One function, {@link readClipboard}, walks the backend plan from
 * {@link planBackends} and returns the first answer it gets. The three payload
 * kinds are mutually exclusive on purpose (see `types.ts`): a screenshot on a
 * clipboard that also advertises a PNG *file URL* must attach the image, not
 * insert a path, because the user pressed a key to get pixels into the message.
 *
 * Everything here is bounded. A hung X server, a Windows interop socket that
 * stopped answering, and a `wl-paste` waiting on a client that never writes are
 * the same failure to the user — the keypress does nothing forever — so every
 * call has a deadline and every failure is either reported or skipped
 * deliberately.
 */

import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

import { isWayland, planBackends, hasGraphicalSession, type Environment } from "./environment.ts";
import { runClipboardCommand, commandExists } from "./exec.ts";
import { sniffImage, normaliseClipboardImage } from "./image-format.ts";
import type { ClipboardImage, ClipboardPayload, ClipboardSource, HistoryEntry } from "./types.ts";

/**
 * Time budget for the whole paste. The per-command deadline is inside this:
 * the first backend that answers wins, and a machine where three backends all
 * hang should cost one keypress, not three.
 */
const TOTAL_READ_BUDGET_MS = 8_000;
const PROBE_TIMEOUT_MS = 1_200;
const TEXT_TIMEOUT_MS = 3_000;

/**
 * Largest file accepted from a pasted path.
 *
 * Matches the attachment cap in `index.ts` (24 MB). A larger file is not
 * converted and the path is pasted as text instead of reading a gigabyte into
 * memory on a keypress.
 */
const MAX_PATH_IMAGE_BYTES = 24 * 1024 * 1024;

/** A path is not a novel; anything longer is text that happens to exist. */
const MAX_PATH_LENGTH = 4_096;

/** MIME types a Linux clipboard tool may advertise for an image, best first. */
const PREFERRED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif", "image/bmp"] as const;

/**
 * MIME types a Linux clipboard tool may advertise for text, best first.
 *
 * Only the type that was actually advertised may be requested. GTK-family and
 * native Wayland toolkits (COSMIC's included) commonly offer *only*
 * `text/plain;charset=utf-8` with no bare `text/plain`, and `wl-paste --type
 * text/plain` then fails with "Clipboard content is not available as requested
 * type": the clipboard is reported as empty and the keypress does nothing.
 */
const PREFERRED_TEXT_TYPES = ["text/plain", "text/plain;charset=utf-8", "UTF8_STRING", "TEXT", "STRING"] as const;

/**
 * What `wl-paste` says when there is no selection owner at all.
 *
 * Non-zero exit is not the same as an empty clipboard — a Wayland connection
 * that failed (a stale `WAYLAND_DISPLAY`, a service without the compositor's
 * socket) also exits non-zero, and calling that "empty" hides a real error and
 * skips every remaining backend.
 */
const WL_EMPTY_MESSAGE = /nothing is copied|no selection|clipboard is empty|empty clipboard/i;

/**
 * A backend that answered "nothing here".
 *
 * The clipboard is empty, or holds only something unusable: the user learns
 * nothing new, and this must not be reported as a failure. It also means the
 * read is finished — a later backend would read a *different* clipboard, and
 * pasting stale X11 text because the Wayland clipboard was empty is worse than
 * pasting nothing.
 */
class NoPayload extends Error {}

/**
 * A backend that could not run at all: not installed, no display, no interop.
 *
 * Deliberately NOT a {@link NoPayload}. "xclip is not installed" is not an
 * answer about the clipboard, and treating it as one turns a machine with no
 * clipboard tool at all into "the clipboard is empty" — a silent no-op on
 * ctrl+v with nothing to search for. These are collected as failures, and a
 * read where every backend was unavailable throws with all the reasons.
 */
class Unavailable extends Error {}

export interface ClipboardReadOptions {
  environment?: Environment;
  /** Injected in tests so a fake daemon can stand in for PowerShell. */
  windows?: {
    paste(): Promise<ClipboardPayload | null>;
    history?(): Promise<HistoryEntry[]>;
    historyPick?(index: number): Promise<ClipboardPayload | null>;
  };
  kernelVersion?: string;
  timeoutMs?: number;
  /**
   * Called as the read advances, so the UI can show real progress.
   *
   * The stage names are the backend being tried or the work being done, not
   * decoration: each one is reported from the code that is about to do it, so a
   * read that hangs shows which step it is stuck on. The callback must not
   * throw; the read does not depend on it and swallows its failures.
   */
  onProgress?: (stage: ReadStage, detail?: string) => void;
  /**
   * The command runner, injected in tests.
   *
   * `wl-paste`/`xclip`/`xsel` read the *real* clipboard through the real
   * display, so without this seam a test that wants to assert "the bridge
   * failed" still executes xsel and gets whatever some other process copied.
   * (Measured: the suite failed only while a browser had a URL on the X11
   * clipboard.) Injecting the runner makes the routing the only variable.
   */
  run?: RunClipboardCommand;
  /**
   * Whether the native helper may be used. `false` in tests.
   *
   * The helper reads the real process environment and the real clipboard (pi
   * exposes no seam), so a test that injects an environment to simulate a
   * broken display would still be answered by whatever this machine happens to
   * have copied. Turning it off makes "every backend failed" deterministic.
   */
  native?: boolean;
}

/** The shape of `runClipboardCommand`, for injection. */
export type RunClipboardCommand = typeof runClipboardCommand;

/** The runner every backend should use. */
function runner(options: ClipboardReadOptions): RunClipboardCommand {
  return options.run ?? runClipboardCommand;
}

/** The stages a read reports. Mirrors `progress.ts`'s `PasteStage` subset. */
export type ReadStage =
  | "starting"
  | "windows"
  | "wayland"
  | "xclip"
  | "xsel"
  | "native"
  | "converting";

function reportProgress(options: ClipboardReadOptions, stage: ReadStage, detail?: string): void {
  try {
    options.onProgress?.(stage, detail);
  } catch {
    // A UI callback must never break a paste.
  }
}

function environmentNow(options: ClipboardReadOptions): Environment {
  return options.environment ?? { platform: process.platform, env: process.env };
}

/**
 * Read the clipboard and return the most useful thing on it.
 *
 * Returns `null` when the clipboard answered and is empty (or only holds
 * something unusable, such as a text/uri-list that is not a local file). Throws
 * when no backend could answer at all: a missing tool, a dead display, or a
 * broken Windows bridge. The distinction matters because pi must not print
 * "Couldn't open the clipboard" for an empty clipboard.
 */
export async function readClipboard(options: ClipboardReadOptions = {}): Promise<ClipboardPayload | null> {
  const environment = environmentNow(options);
  const plan = planBackends(environment, options.kernelVersion);
  const deadline = Date.now() + (options.timeoutMs ?? TOTAL_READ_BUDGET_MS);
  const failures: string[] = [];
  // One runner for the whole read so every backend sees the same seam.
  options = { ...options, run: options.run ?? runClipboardCommand };

  for (const backend of plan.order) {
    if (Date.now() >= deadline) {
      failures.push("clipboard read timed out");
      break;
    }
    try {
      reportProgress(options, backendStage(backend), stageDetail(backend));
      const payload = await readWithBackend(backend, environment, options, deadline);
      if (payload) return payload;
      // A backend that ran and found nothing is the answer — but only if every
      // backend before it was merely *unavailable* rather than broken. If the
      // source of truth failed (the Windows bridge on WSL, say) and a fallback
      // reads a different clipboard that happens to be empty, reporting
      // "clipboard is empty" would be a lie about a screenshot the user can
      // see on screen. So an earlier hard failure wins over a later empty.
      if (failures.length === 0) return null;
      throw new Error(describeFailure(environment, failures));
    } catch (error) {
      if (error instanceof NoPayload) {
        if (failures.length === 0) return null;
        throw new Error(describeFailure(environment, failures));
      }
      // `Unavailable` (could not run) and real failures both mean this backend
      // told us nothing, so the next one gets a turn; both are kept so a read
      // that ends with no answer can say why.
      failures.push(`${backend}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  throw new Error(describeFailure(environment, failures));
}

/** Map a backend name to the stage the UI knows about. */
function backendStage(backend: "windows-bridge" | "wl-paste" | "xclip" | "xsel" | "native"): ReadStage {
  switch (backend) {
    case "windows-bridge":
      return "windows";
    case "wl-paste":
      return "wayland";
    default:
      return backend;
  }
}

/** A short human phrase for a backend, shown next to the spinner. */
function stageDetail(backend: "windows-bridge" | "wl-paste" | "xclip" | "xsel" | "native"): string | undefined {
  switch (backend) {
    case "windows-bridge":
      return undefined;
    case "wl-paste":
      return "(wl-paste)";
    case "xclip":
      return "(xclip)";
    case "xsel":
      return "(xsel)";
    case "native":
      return "(system helper)";
  }
}

function describeFailure(environment: Environment, failures: string[]): string {
  const detail = failures.length > 0 ? ` (${failures.join("; ")})` : "";
  const plan = planBackends(environment);
  if (plan.order[0] === "windows-bridge") {
    return `Could not read the Windows clipboard from WSL${detail}. Check that interop is enabled (/.wslconfig) and that powershell.exe runs.`;
  }
  if (environment.platform === "linux") {
    return `Could not read the ${plan.description}${detail}. Try installing a clipboard tool: ${
      isWayland(environment.env) ? "wl-clipboard (wl-paste) or xclip" : "xclip or xsel"
    }.`;
  }
  return `Could not read the ${plan.description}${detail}.`;
}

async function readWithBackend(
  backend: "windows-bridge" | "wl-paste" | "xclip" | "xsel" | "native",
  environment: Environment,
  options: ClipboardReadOptions,
  deadline: number,
): Promise<ClipboardPayload | null> {
  switch (backend) {
    case "windows-bridge":
      return readWindowsBridge(options, deadline);
    case "wl-paste":
      return readWayland(runner(options), environment, deadline);
    case "xclip":
      return readXclip(runner(options), deadline);
    case "xsel":
      return readXsel(runner(options), environment, deadline);
    case "native":
      if (options.native === false) throw new Unavailable("native clipboard helper disabled for this read");
      return readNative(environment, deadline);
  }
}

// ── Windows bridge (WSL) ────────────────────────────────────────────────────

/**
 * Read through the resident PowerShell daemon.
 *
 * The daemon answers all three kinds in one round trip (`PASTE`), because the
 * priority decision ("is there an image? then files? then text?") needs all
 * three answers and three trips would triple the latency on a keypress.
 */
async function readWindowsBridge(
  options: ClipboardReadOptions,
  deadline: number,
): Promise<ClipboardPayload | null> {
  if (!options.windows) {
    throw new Unavailable("no Windows bridge available");
  }
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error("deadline exceeded");
  const payload = await options.windows.paste();
  if (!payload) throw new NoPayload("empty");
  if (payload.kind !== "image") return payload;
  return { kind: "image", image: await normaliseImage(payload.image) };
}

// ── Wayland ────────────────────────────────────────────────────────────────

async function wlListTypes(run: RunClipboardCommand, deadline: number): Promise<string[] | null> {
  const result = await run("wl-paste", ["--list-types"], {
    timeoutMs: Math.min(PROBE_TIMEOUT_MS, Math.max(200, deadline - Date.now())),
  });
  if (result.missing) return null;
  if (result.code !== 0) {
    // `wl-paste` exits non-zero both for an empty selection and for a display
    // it cannot reach. The message is the only thing that tells them apart.
    const message = (result.stderr || result.stdout.toString("utf8")).trim();
    if (WL_EMPTY_MESSAGE.test(message)) return [];
    const reason = message.split(/\r?\n/)[0]?.slice(0, 200);
    throw new Error(
      reason ||
        `wl-paste --list-types ${result.timedOut ? "timed out" : "failed"}${result.timedOut ? "" : ` (exit ${result.code ?? "no status"})`}`,
    );
  }
  return result.stdout
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function readWayland(run: RunClipboardCommand, environment: Environment, deadline: number): Promise<ClipboardPayload | null> {
  const types = await wlListTypes(run, deadline);
  if (types === null) {
    throw new Unavailable("wl-paste is not installed");
  }
  if (types.length === 0) {
    // wl-paste answered but listed nothing: either an empty clipboard or no
    // compositor access. Fall through to the other backends rather than
    // claiming the clipboard is empty, because XWayland may still have content.
    throw new NoPayload("empty");
  }

  const imageType = pickImageType(types);
  let imageFailure: string | null = null;
  if (imageType) {
    const read = await run("wl-paste", ["--type", imageType, "--no-newline"], {
      timeoutMs: Math.min(TEXT_TIMEOUT_MS, Math.max(200, deadline - Date.now())),
    });
    if (read.code === 0 && read.stdout.length > 0) {
      try {
        return { kind: "image", image: await normaliseImage(bytesToImage(read.stdout, "wl-paste", imageType)) };
      } catch (error) {
        // The clipboard advertised an image we cannot attach (an SVG or AVIF
        // from a browser, say). That is no reason to paste *nothing*: the same
        // clipboard usually also carries text, and the URI/text branches below
        // may still have something usable. Keep the reason for the error if
        // they do not.
        imageFailure = error instanceof Error ? error.message : String(error);
      }
    }
  }

  const filePayload = await readUriListFrom(run, "wl-paste", ["--type", "text/uri-list", "--no-newline"], deadline);
  if (filePayload) return filePayload;

  const textType = pickTextType(types);
  if (textType) {
    const read = await run("wl-paste", ["--no-newline", "--type", textType], {
      timeoutMs: Math.min(probeTimeout(deadline), Math.max(200, deadline - Date.now())),
    });
    if (read.code === 0) {
      const text = read.stdout.toString("utf8");
      if (text) return { kind: "text", text };
    }
  }

  if (imageFailure) throw new Error(`${imageType} payload is not usable (${imageFailure})`);
  throw new NoPayload(`nothing usable among ${types.join(", ")}`);
}

/**
 * Pick a text type that was actually advertised.
 *
 * The bare `text/plain` first, because it is what most toolkits offer, then the
 * parameterised UTF-8 variant, then the X11-era aliases some apps still put on
 * a Wayland selection. A parameterised fallback catches the rest
 * (`text/plain;charset=iso-8859-1`): `wl-paste` will not answer a type that is
 * not on the list, so guessing `text/plain` when only a variant was offered
 * turns a clipboard with text on it into "nothing to paste".
 */
export function pickTextType(types: readonly string[]): string | null {
  const normalised = types.map((type) => type.trim().toLowerCase());
  for (const preferred of PREFERRED_TEXT_TYPES) {
    const index = normalised.findIndex((type) => type === preferred.toLowerCase());
    if (index >= 0) return types[index] ?? null;
  }
  const parameterised = normalised.findIndex((type) => type.startsWith("text/plain;"));
  return parameterised >= 0 ? (types[parameterised] ?? null) : null;
}

function pickImageType(types: readonly string[]): string | null {
  const normalised = types.map((type) => type.trim().toLowerCase());
  for (const preferred of PREFERRED_IMAGE_TYPES) {
    const index = normalised.findIndex((type) => type.split(";")[0]?.trim() === preferred);
    if (index >= 0) return types[index] ?? null;
  }
  for (const type of types) {
    const base = type.split(";")[0]?.trim().toLowerCase();
    if (base?.startsWith("image/")) return type;
  }
  return null;
}

// ── X11: xclip ─────────────────────────────────────────────────────────────

async function readXclip(run: RunClipboardCommand, deadline: number): Promise<ClipboardPayload | null> {
  const targets = await run("xclip", ["-selection", "clipboard", "-t", "TARGETS", "-o"], {
    timeoutMs: probeTimeout(deadline),
  });
  if (targets.missing) throw new Unavailable("xclip is not installed");
  // A non-zero exit here commonly means "clipboard is empty" (nothing owns the
  // selection), not a broken install, so the TARGETS list is best-effort.
  const advertised = targets.code === 0
    ? targets.stdout
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    : [];

  const imageType = pickImageType(advertised);
  if (imageType) {
    const read = await run("xclip", ["-selection", "clipboard", "-t", imageType, "-o"], {
      timeoutMs: Math.min(TEXT_TIMEOUT_MS, Math.max(200, deadline - Date.now())),
    });
    if (read.code === 0 && read.stdout.length > 0) {
      return { kind: "image", image: await normaliseImage(bytesToImage(read.stdout, "xclip", imageType)) };
    }
  }

  const filePayload = await readUriListFrom(run, "xclip", ["-selection", "clipboard", "-t", "text/uri-list", "-o"], deadline);
  if (filePayload) return filePayload;

  const read = await run("xclip", ["-selection", "clipboard", "-out"], {
    timeoutMs: Math.min(TEXT_TIMEOUT_MS, Math.max(200, deadline - Date.now())),
  });
  if (read.code === 0) {
    const text = read.stdout.toString("utf8");
    if (text) return { kind: "text", text };
  }
  throw new NoPayload("nothing usable");
}

// ── X11: xsel ──────────────────────────────────────────────────────────────

/**
 * Read through `xsel`.
 *
 * `xsel` has no `--target` option (`xsel 1.2.1`: "Usage: xsel [options]" for
 * any `--target`, exit 0 and the usage text on stdout — measured). So the only
 * things it can do are the plain text selection and the primary selection,
 * which makes it a text-only fallback. It is listed anyway because on an X11
 * box with no `xclip` it is often the only tool installed, and losing text
 * paste would be worse than losing image paste.
 *
 * The trap: `xsel -b -o` exits 0 and prints nothing when the clipboard holds an
 * image. That is indistinguishable from an empty clipboard, so callers must not
 * treat an empty xsel read as authoritative when an earlier backend already
 * said "image" — the plan ordering handles this by putting xsel last.
 */
async function readXsel(run: RunClipboardCommand, environment: Environment, deadline: number): Promise<ClipboardPayload | null> {
  if (isWayland(environment.env) && !environment.env.DISPLAY) {
    throw new Unavailable("xsel needs an X server");
  }
  const read = await run("xsel", ["--clipboard", "--output"], {
    timeoutMs: Math.min(TEXT_TIMEOUT_MS, Math.max(200, deadline - Date.now())),
  });
  if (read.missing) throw new Unavailable("xsel is not installed");
  if (read.timedOut) throw new Error("xsel timed out");
  // `xsel` prints its usage to stdout and exits 0 for an unsupported flag.
  // Nothing is ever passed here that triggers it, but a future option change
  // should fail loudly rather than paste a page of usage text.
  if (read.code === 0 && read.stdout.length > 0) {
    const text = read.stdout.toString("utf8");
    if (!text.startsWith("Usage: xsel")) return { kind: "text", text };
  }
  throw new NoPayload("empty");
}

// ── Native (pi-tui helper) and macOS ──────────────────────────────────────

async function readNative(environment: Environment, _deadline: number): Promise<ClipboardPayload | null> {
  // `getNativeClipboard()` reads `process.env.DISPLAY` itself and has no way to
  // take an environment, so the caller's environment is enforced here instead.
  // Without this, a read planned for a headless machine would still reach the
  // X11 helper whenever the real process happened to have DISPLAY set — which
  // is exactly the situation a test injects an environment to escape.
  if (environment.platform === "linux" && !hasGraphicalSession(environment.env)) {
    throw new Unavailable("no graphical session");
  }
  const { getNativeClipboard } = await import("@earendil-works/pi-tui");
  const clipboard = getNativeClipboard();
  if (!clipboard) throw new Unavailable("native clipboard helper unavailable");

  // Files first on macOS: a Finder copy puts both a file URL and the image
  // bytes on the pasteboard, and pi's own behaviour is to insert the path.
  // (On WSL the bridge already decided image-first; this branch is not used
  // there unless the bridge is unavailable.)
  try {
    const paths = await clipboard.getFilePaths?.();
    if (paths && paths.length > 0) return { kind: "files", paths: [...paths] };
  } catch {
    // A failing path read must not cost the image read.
  }

  try {
    const bytes = await withDeadline(clipboard.getImage(), 3_000, "native image read");
    if (bytes && bytes.length > 0) {
      return { kind: "image", image: await normaliseImage(bytesToImage(Buffer.from(bytes), "native")) };
    }
  } catch {
    // Fall through to text.
  }

  try {
    const text = await withDeadline(clipboard.getText(), 3_000, "native text read");
    if (text) return { kind: "text", text };
  } catch {
    // Nothing.
  }

  if (environment.platform === "darwin") {
    const mac = await readPbpaste(environment);
    if (mac) return mac;
  }
  throw new NoPayload("empty");
}

/** Fallback for macOS when the native helper is missing (rare, but Node-only installs). */
async function readPbpaste(environment: Environment): Promise<ClipboardPayload | null> {
  if (environment.platform !== "darwin") return null;
  const png = await runClipboardCommand("osascript", ["-e", "get the clipboard as «class PNGf»"], {
    timeoutMs: 4_000,
  });
  if (png.code === 0) {
    const raw = png.stdout.toString("utf8").trim();
    // AppleScript returns `«data PNGf89504E47...»`.
    const hex = /«data PNGf([0-9A-Fa-f]+)»/.exec(raw)?.[1];
    if (hex) {
      const bytes = Buffer.from(hex, "hex");
      if (bytes.length > 0) {
        return { kind: "image", image: await normaliseImage(bytesToImage(bytes, "osascript")) };
      }
    }
  }
  const text = await runClipboardCommand("pbpaste", [], { timeoutMs: 3_000 });
  if (text.code === 0) {
    const value = text.stdout.toString("utf8");
    if (value) return { kind: "text", text: value };
  }
  throw new NoPayload("empty");
}

// ── Shared helpers ─────────────────────────────────────────────────────────

function probeTimeout(deadline: number): number {
  return Math.max(200, Math.min(PROBE_TIMEOUT_MS, deadline - Date.now()));
}

function withDeadline<T>(promise: Promise<T> | undefined, ms: number, what: string): Promise<T | undefined> {
  if (!promise) return Promise.resolve(undefined);
  return new Promise<T | undefined>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Read a `text/uri-list` payload and turn local `file://` entries into paths.
 *
 * Only `file` URIs become paths. A browser copying a link puts an `http` URI
 * here, and inserting that as a "file" would be wrong; such a payload is
 * skipped so the text branch can paste the URL itself.
 */
async function readUriListFrom(run: RunClipboardCommand, command: string, args: string[], deadline: number): Promise<ClipboardPayload | null> {
  const read = await run(command, args, { timeoutMs: probeTimeout(deadline) });
  if (read.code !== 0 || read.stdout.length === 0) return null;
  const paths = parseUriList(read.stdout.toString("utf8"));
  if (paths.length === 0) return null;
  return { kind: "files", paths };
}

/** Parse a `text/uri-list` body into local filesystem paths. */
export function parseUriList(body: string): string[] {
  const paths: string[] = [];
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    if (!line.toLowerCase().startsWith("file://")) continue;
    const resolved = fileUriToPath(line);
    if (resolved) paths.push(resolved);
  }
  return paths;
}

/**
 * Convert a `file://` URI to a path.
 *
 * `new URL().pathname` percent-decodes and keeps the leading slash, which is
 * the path on POSIX. On Windows the leading slash before a drive letter has to
 * go (`/C:/x` → `C:/x`), and a UNC host becomes `\\host\share`.
 */
export function fileUriToPath(uri: string): string | null {
  try {
    const url = new URL(uri);
    if (url.protocol !== "file:") return null;
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      pathname = url.pathname;
    }
    if (url.host) {
      return `//${url.host}${pathname}`;
    }
    return pathname;
  } catch {
    return null;
  }
}

function bytesToImage(bytes: Uint8Array, source: ClipboardSource, declaredMimeType?: string): ClipboardImage {
  const buffer = bytes instanceof Buffer ? bytes : Buffer.from(bytes);
  const normalised = normaliseClipboardImage(buffer, declaredMimeType);
  if (!normalised) {
    throw new Error("clipboard payload is not a supported image format");
  }
  return {
    bytes: new Uint8Array(buffer),
    mimeType: normalised.mimeType,
    source,
  };
}

/**
 * Convert an unsupported image to PNG and read its size.
 *
 * pi's `convertToPng` is used rather than a local decoder: it is the same
 * Photon path pi uses for every other inline image, so a clipboard BMP renders
 * exactly like a BMP attached with `@file`. The dimension read afterwards works
 * on the PNG the conversion produced (the input may have no readable header at
 * all, which is true of a bare DIB).
 */
async function normaliseImage(image: ClipboardImage): Promise<ClipboardImage> {
  // A BMP needs converting: pi accepts PNG/JPEG/GIF/WebP inline, and its own
  // model-facing resize path would reject anything else.
  if (image.mimeType !== "image/bmp") return image;
  try {
    const { convertToPng } = await import("@earendil-works/pi-coding-agent");
    const converted = await convertToPng(Buffer.from(image.bytes).toString("base64"), "image/bmp");
    if (!converted) return image;
    return {
      bytes: new Uint8Array(Buffer.from(converted.data, "base64")),
      mimeType: converted.mimeType,
      source: image.source,
    };
  } catch {
    return image;
  }
}

/**
 * Read the Windows clipboard history.
 *
 * Only the WSL bridge can do this: the WinRT history API has no Linux
 * equivalent and no Win32 one either. Returns an empty array rather than
 * throwing when history is disabled in Windows, because "history is off" is a
 * configuration state the user can fix and not an error in the paste path.
 */
export async function readClipboardHistory(options: ClipboardReadOptions = {}): Promise<HistoryEntry[]> {
  if (!options.windows?.history) return [];
  try {
    return await options.windows.history();
  } catch {
    return [];
  }
}

/**
 * Restore one history entry and read it.
 *
 * Windows does the restore (`SetHistoryItemAsContent`), which also makes the
 * entry the current clipboard — the same thing Win+V does. That side effect is
 * wanted: the user picked it, so it should be what a later paste gets.
 */
export async function readHistoryEntry(
  index: number,
  options: ClipboardReadOptions = {},
): Promise<ClipboardPayload | null> {
  if (!options.windows?.historyPick) return null;
  const payload = await options.windows.historyPick(index);
  if (!payload) return null;
  if (payload.kind !== "image") return payload;
  return { kind: "image", image: await normaliseImage(payload.image) };
}

// Re-exported for the settings/paste modules that need to describe the machine.
export { hasGraphicalSession, sniffImage };

/** Expand a leading `~` so a path pasted from a shell prompt is usable. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  return path;
}

/** Whether a path exists and is a regular file; used to accept pasted image paths. */
export function isReadableFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve clipboard text that is really a path to an image file on disk.
 *
 * Some viewers copy a file's *path* rather than its pixels: COSMIC's image
 * viewer offers `Ctrl+Shift+C` for the file path and other actions for the
 * image, and a file manager's "Copy" is a `text/uri-list` (handled elsewhere).
 * Pasting `/home/me/Downloads/shot.jpeg` as text is a correct reading of the
 * clipboard but not what the user meant by pressing paste on a picture, so
 * that text is offered to this function first.
 *
 * Deliberately conservative: exactly one line, an absolute path (after `~`
 * expansion and `file://` decoding), an existing regular file, and bytes whose
 * signature is an image format pi can take. Anything else returns `null` and
 * the text pastes unchanged — a path-shaped sentence must survive.
 *
 * Returns `null` rather than throwing for every failure: this runs inside the
 * text branch of a paste, where "not an image path" is an ordinary answer.
 */
export async function imageFromPastedPath(text: string): Promise<ClipboardPayload | null> {
  const path = pastedImagePath(text);
  if (!path) return null;
  let bytes: Buffer;
  try {
    const stats = statSync(path);
    if (!stats.isFile() || stats.size === 0 || stats.size > MAX_PATH_IMAGE_BYTES) return null;
    bytes = readFileSync(path);
  } catch {
    return null;
  }
  try {
    const image = await normaliseImage(bytesToImage(new Uint8Array(bytes), "file-path"));
    return { kind: "image", image };
  } catch {
    // Not a supported format, or a BMP pi could not convert: paste the path.
    return null;
  }
}

/**
 * Extract a candidate path from one line of clipboard text, or `null`.
 *
 * Kept separate from the read so the acceptance rules are testable without a
 * filesystem, and so a caller can ask "would this be treated as an image?"
 * without reading the file.
 */
export function pastedImagePath(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_PATH_LENGTH) return null;
  // One line only: a copied shell transcript or a message with a path in it is
  // text, not a file the user meant to attach.
  if (/[\r\n\0]/.test(trimmed)) return null;

  let candidate = trimmed;
  // A shell or terminal copy often wraps the path in quotes.
  const quoted = /^(["'])(.*)\1$/s.exec(candidate);
  if (quoted?.[2] !== undefined) candidate = quoted[2].trim();
  if (!candidate) return null;

  if (/^file:/i.test(candidate)) {
    const resolved = fileUriToPath(candidate);
    if (!resolved) return null;
    candidate = resolved;
  }

  candidate = expandHome(candidate);
  // A relative path would resolve against pi's cwd, which has nothing to do
  // with what the clipboard's author saw. Only absolute paths are trusted.
  if (!isAbsolute(candidate)) return null;
  return candidate;
}

/** Whether a command exists; re-exported so the doctor command can probe tools. */
export { commandExists };
