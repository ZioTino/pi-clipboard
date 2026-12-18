/**
 * pi-clipboard — native clipboard image paste for pi.
 *
 * ## What this replaces, and why
 *
 * `@pi-archimedes/image-paste` is not installed on this machine to begin with,
 * in the sense that it cannot work on it: it reads images through
 * `wl-paste`/`xclip` and through pi-tui's native X11 helper, and on WSLg none of
 * those ever see an image. WSLg bridges the Windows clipboard into Linux for
 * text only — X11 `TARGETS` on a clipboard that demonstrably holds a bitmap
 * lists `TIMESTAMP TARGETS UTF8_STRING TEXT` and nothing image-shaped (measured
 * on WSLg 1.0.79). So every screenshot pasted with it fell through to "no
 * image", and on this machine it had a second problem: it claimed `ctrl+v` and
 * then failed to bind it, because it wants a `~/.pi/agent/keybindings.json` it
 * will create but cannot create in a non-interactive session.
 *
 * This extension reads the clipboard where the image actually lives:
 *
 * - **WSL** → a resident PowerShell daemon that reads the Windows clipboard
 *   through WinForms (`Clipboard.GetImage()`), which sees every screenshot,
 *   browser copy, and snipping-tool capture. It also reaches the **Windows
 *   clipboard history** (Win+V) through the WinRT API, so a screenshot from ten
 *   minutes ago is still pasteable.
 * - **Linux** → `wl-paste` on Wayland, `xclip` and `xsel` on X11, in that
 *   order for each, with the native pi-tui helper as a last resort.
 * - **macOS / Windows** → pi-tui's native helper, with `osascript` and
 *   `pbpaste` as a macOS fallback.
 *
 * ## How an image becomes an attachment
 *
 * pi exposes no "attach an image to the draft" call, so the extension uses the
 * two hooks that exist: insert a marker into the editor on paste, and transform
 * the prompt on submit. See `queue.ts` for why the marker is the contract.
 */

import { readFileSync } from "node:fs";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { CustomEditor } from "@earendil-works/pi-coding-agent";

import {
  commandExists,
  imageFromPastedPath,
  readClipboard,
  readClipboardHistory,
  readHistoryEntry,
} from "./clipboard.ts";
import { planBackends, type Environment } from "./environment.ts";
import { createPasteQueue, removeMarkerFromText, type PasteQueue } from "./queue.ts";
import type { RendererTheme, SentPreviewData } from "./preview.ts";
import {
  SENT_PREVIEW_ENTRY,
  createImagePreview,
  renderSentPreview,
  toSentPreviewData,
} from "./preview.ts";
import { PasteProgress, createPasteProgressWidget, terminalSupportsImages } from "./progress.ts";
import { isFullscreenMode } from "./pi-mode.ts";
import { loadSettings, updateSetting } from "./settings.ts";
import { createWindowsBridge, type WindowsBridge } from "./windows-bridge.ts";
import type { ClipboardPayload, HistoryEntry, PendingImage } from "./types.ts";

const STATUS_KEY = "pi-clipboard";
const PREVIEW_WIDGET_KEY = "pi-clipboard-preview";
const PROGRESS_WIDGET_KEY = "pi-clipboard-progress";
const MAX_IMAGE_BYTES = 24 * 1024 * 1024;

/**
 * The version of the code that is actually loaded.
 *
 * `/reload` re-imports the extension from disk, but a session started before a
 * change keeps the old module until it does. Printing this in the doctor output
 * answers "did my reload take effect?" without guessing.
 */
export function extensionVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * Marks an editor factory as ours.
 *
 * `session_start` runs on every `/new`, `/resume`, and `/reload`, and pi keeps
 * the installed `setEditorComponent` factory on the interactive mode instance
 * across those. So "capture the previous factory and wrap it" — the right thing
 * for another extension's editor — also wraps *our own* factory on the next
 * session_start, and the chain grows by one frame per session for the life of
 * the process. Unwrapping our own layer keeps the chain flat while still
 * preserving a genuinely foreign editor underneath.
 *
 * A `Symbol.for` key rather than a module-level Set: pi may load this module
 * more than once (reload, a subagent), and the marker has to be recognised
 * across those instances to stay idempotent.
 */
const OWN_EDITOR_FACTORY = Symbol.for("pi-clipboard.own-editor-factory");

type EditorFactory = (tui: any, theme: any, keybindings: any) => any;
type MarkedFactory = EditorFactory & { [OWN_EDITOR_FACTORY]?: true };

/**
 * Per-session state.
 *
 * Everything mutable lives here and is created by one factory call, so a
 * subagent's session cannot clear the main session's queue (both run in one
 * process; see the note in `queue.ts`).
 */
interface SessionState {
  ctx: ExtensionContext | null;
  queue: PasteQueue;
  /** A paste is in flight; guards against a second `ctrl+v` racing the first. */
  busy: boolean;
  /** True once a terminal-input listener was installed for this editor. */
  terminalListenerInstalled: boolean;
  /** Disposer for the terminal-input listener. */
  removeTerminalListener: (() => void) | null;
  /** Stops the change listener that keeps the preview in sync with the draft. */
  removeChangeListener: (() => void) | null;
  /** Marker text last seen in the draft, used to detect marker removal by hand. */
  lastDraft: string;
  /**
   * What the next transcript entries should show, recorded at submit.
   *
   * The entry is written on the next `before_provider_request`, not in the
   * `input` hook: the input hook runs before pi appends the user's message, so
   * an entry appended there sits *above* the message as a second block.
   * `turn_start` is still too early (the message is added after it), but by the
   * provider request the message is in the chat, so the attachment lands
   * directly under it — and after it in the session file for a later resume.
   */
  pendingPreviews: SentPreviewData[];
  /**
   * The TUI the preview widget factory was last handed.
   *
   * The renderer mode lives on it, and that is what decides whether a mouse
   * click can reach the preview at all. Kept here because the doctor command
   * needs to report it and has no other way to reach the renderer.
   */
  lastTui: unknown;
}

function environmentNow(): Environment {
  return { platform: process.platform, env: process.env };
}

export interface ClipboardExtensionOptions {
  /** Injected in tests so no PowerShell is spawned. */
  windows?: WindowsBridge;
  /** Injected in tests. */
  environment?: Environment;
  /** Injected in tests. */
  read?: typeof readClipboard;
  /** Injected in tests. */
  history?: typeof readClipboardHistory;
  /** Injected in tests. */
  historyPick?: typeof readHistoryEntry;
}

/**
 * The paste action.
 *
 * One keypress, one outcome, in the order the user expects: an image becomes an
 * attachment, copied files become paths, and text is pasted as text. Branches
 * are mutually exclusive — nothing ever double-inserts.
 *
 * The `busy` guard matters more than it looks: the image read can take up to
 * the Windows daemon's startup on a cold process, and a held key would
 * otherwise queue a dozen reads behind each other and paste a dozen markers.
 *
 * Progress is reported from here because this is the only place that knows the
 * read started. The widget is installed before the first `await` so the user
 * sees feedback before any backend is touched, and cleared in `finally` so it
 * cannot outlive the work whether the read succeeds, fails, or times out.
 */
async function performPaste(
  state: SessionState,
  ctx: ExtensionContext,
  readers: Pick<ClipboardExtensionOptions, "read" | "environment" | "windows">,
): Promise<void> {
  if (state.busy) return;
  if (!state.ctx) return;
  const read = readers.read ?? readClipboard;
  const progress = new PasteProgress();
  state.busy = true;
  showProgress(ctx, progress);
  try {
    const payload = await read({
      environment: readers.environment ?? environmentNow(),
      windows: readers.windows,
      onProgress: (stage, detail) => progress.enter(stage, detail),
    });
    progress.finish();
    clearProgress(ctx, state);

    if (!payload) {
      ctx.ui.notify("Clipboard has nothing to paste.", "info");
      return;
    }

    await applyPayload(state, ctx, payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Clipboard paste failed: ${message}`, "warning");
  } finally {
    // Both paths: a throw between `showProgress` and `clearProgress` must not
    // leave a spinner above a finished editor.
    progress.finish();
    clearProgress(ctx, state);
    state.busy = false;
  }
}

/** Forget everything that belongs to one session. */
function closeSessionState(state: SessionState): void {
  state.queue.drop();
  state.lastDraft = "";
  state.pendingPreviews = [];
  state.busy = false;
}

/** Install the in-flight widget. Shared by paste and history-restore. */
function showProgress(ctx: ExtensionContext, progress: PasteProgress): void {
  try {
    ctx.ui.setWidget(
      PROGRESS_WIDGET_KEY,
      (tui, theme) => createPasteProgressWidget(tui, progress, theme),
      { placement: "aboveEditor" },
    );
  } catch {
    // Progress is a courtesy; losing it must never fail a paste.
  }
}

/**
 * Push the current `mirrorClipboard` setting into the resident host.
 *
 * Called at session start and whenever the setting is flipped. Silent on every
 * failure: a host that cannot toggle the watcher (an old binary, a machine
 * where the compiled host did not build) simply does not mirror, and the paste
 * path is unaffected.
 */
async function applyMirrorSetting(windows: WindowsBridge | undefined): Promise<void> {
  if (!windows) return;
  try {
    await windows.setMirror(loadSettings().mirrorClipboard);
  } catch {
    // The watcher is optional.
  }
}

/**
 * Show a short-lived message in the footer instead of the chat log.
 *
 * `ctx.ui.notify(message, "info")` calls pi's `showStatus`, which appends a
 * permanent line to the chat container — so "Removed [Image #1]." stayed in the
 * transcript forever and every removal added another one (the reported bug).
 * The footer status slot is the right place for something that describes a
 * moment rather than a fact: `setStatus(key, ...)` replaces its own content and
 * is cleared by the caller.
 *
 * Cleared on a timer, and by the next paste (see {@link pasteStatus}), so two
 * messages cannot overlap. The timer is `unref`'d: a forgotten status must
 * never hold pi's event loop open.
 */
function flashStatus(ctx: ExtensionContext, text: string, ms = 2_500): void {
  try {
    ctx.ui.setStatus(STATUS_KEY, text);
  } catch {
    return;
  }
  if (flashTimer) clearTimeout(flashTimer);
  flashTimer = setTimeout(() => {
    flashTimer = null;
    try {
      ctx.ui.setStatus(STATUS_KEY, undefined);
    } catch {
      // Nothing to clear.
    }
  }, ms);
  flashTimer.unref?.();
}

/** The pending auto-clear of a {@link flashStatus} message. */
let flashTimer: ReturnType<typeof setTimeout> | null = null;

/** Remove the in-flight widget. Idempotent. */
function clearProgress(ctx: ExtensionContext, _state: SessionState): void {
  try {
    ctx.ui.setWidget(PROGRESS_WIDGET_KEY, undefined);
  } catch {
    // Nothing to clear.
  }
}

async function applyPayload(state: SessionState, ctx: ExtensionContext, payload: ClipboardPayload): Promise<void> {
  switch (payload.kind) {
    case "image": {
      const settings = loadSettings();
      if (!settings.attachImages) {
        // Deliberate fallback to pi's own behaviour: write a temp file and
        // insert the path. The model then reads it back with the read tool.
        const path = await writeTempImage(payload.image.bytes, payload.image.mimeType);
        ctx.ui.pasteToEditor(path);
        return;
      }
      if (payload.image.bytes.length > MAX_IMAGE_BYTES) {
        ctx.ui.notify(
          `Image too large to paste (${(payload.image.bytes.length / 1024 / 1024).toFixed(1)} MB > ${
            MAX_IMAGE_BYTES / 1024 / 1024
          } MB).`,
          "warning",
        );
        return;
      }
      // A text-only model silently drops image blocks at the provider, which
      // looks like the extension failed: the user sees the preview and the
      // marker, sends, and the model says it cannot see an image. Attaching
      // anyway is still right (switching model in the same session makes the
      // attachment usable, and the transcript entry keeps the picture), but
      // the user deserves to know before they write the prompt.
      if (!modelAcceptsImages(ctx)) {
        ctx.ui.notify(
          `The current model (${ctx.model?.name ?? ctx.model?.id ?? "unknown"}) does not accept images. ` +
            "The image is attached and visible here, but the model will not receive it. " +
            "Switch to a vision-capable model, or set attachImages=false to paste a file path instead.",
          "warning",
        );
      }
      const pending = state.queue.add(payload.image);
      ctx.ui.pasteToEditor(`${pending.marker} `);
      refreshPreviewWidget(state, ctx);
      const dimensions = pending.width && pending.height ? ` ${pending.width}×${pending.height}` : "";
      // Clears any "removed [Image #n]" left over from a previous removal, so
      // the footer always describes the most recent action.
      flashStatus(ctx, `pasted${dimensions}`, 4_000);
      return;
    }
    case "files": {
      // A copied file in a file manager is a path on the clipboard, and pi
      // inserts paths as text. One per line is what a shell prompt wants.
      ctx.ui.pasteToEditor(payload.paths.join("\n"));
      return;
    }
    case "text": {
      // A viewer that copies the file path rather than the pixels (COSMIC's
      // image viewer is one) would otherwise insert a path into the prompt.
      // Re-entering applyPayload keeps one image-attachment path for clipboard
      // bytes and for file bytes alike. Skipped when attachImages is false:
      // then the user asked for paths.
      const settings = loadSettings();
      if (settings.attachImages && settings.attachImagePaths) {
        const fromPath = await imageFromPastedPath(payload.text);
        if (fromPath) return applyPayload(state, ctx, fromPath);
      }
      // pasteToEditor goes through pi's bracketed-paste handler, which ends the
      // paste at the first `ESC [ 2 0 1 ~`. An escape byte arriving *from the
      // clipboard* would therefore truncate the paste, so it is stripped.
      // Everything else survives the editor's own control-character filter.
      ctx.ui.pasteToEditor(payload.text.replace(/\u001b/g, ""));
      return;
    }
  }
}

async function writeTempImage(bytes: Uint8Array, mimeType: string): Promise<string> {
  const { writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { randomUUID } = await import("node:crypto");
  const extension = mimeType === "image/jpeg" ? "jpg" : (mimeType.split("/")[1] ?? "png");
  const path = join(tmpdir(), `pi-clipboard-${randomUUID()}.${extension}`);
  writeFileSync(path, bytes, { mode: 0o600 });
  return path;
}

/**
 * Whether the active model accepts image input.
 *
 * pi's model records carry `input: ("text" | "image")[]`, but a hand-written
 * `models.json` entry (which is how a custom provider is wired up) defaults to
 * `["text"]` — model-config.js:39 — so a multimodal model behind a custom
 * provider is reported as text-only unless the entry says otherwise. The check
 * is therefore advisory and errs toward "unknown → assume yes": wrongly
 * warning on every paste is worse than the silent drop this is trying to
 * explain, and the drop is still visible in the transcript.
 */
export function modelAcceptsImages(ctx: { model?: { input?: readonly string[] } } | null): boolean {
  const input = ctx?.model?.input;
  if (!Array.isArray(input)) return true;
  return input.includes("image");
}

// ── Preview widget ─────────────────────────────────────────────────────────

/**
 * Show the pending images above the editor.
 *
 * Rebuilt from scratch on every change rather than diffed: the widget is at
 * most a few images and pi re-renders it wholesale anyway. The widget is
 * cleared when the queue empties so it cannot outlive its images.
 */
function refreshPreviewWidget(state: SessionState, ctx: ExtensionContext): void {
  const settings = loadSettings();
  const images = state.queue.all();
  if (!settings.preview || images.length === 0) {
    ctx.ui.setWidget(PREVIEW_WIDGET_KEY, undefined);
    if (images.length === 0) ctx.ui.setStatus(STATUS_KEY, undefined);
    return;
  }
  ctx.ui.setWidget(
    PREVIEW_WIDGET_KEY,
    (tui, theme) => {
      state.lastTui = tui;
      // Mouse reporting is only enabled by the fullscreen renderer
      // (`TuiAltScreen` writes the 1000/1002/1003/1006 sequences on start;
      // `TuiMainScreen` never does), so a click can only reach a widget there.
      // The hint names the click only when a click can happen; in the regular
      // renderer it would be a promise the terminal cannot keep. The mode is
      // read from the TUI the factory is handed, never cached: pi can switch
      // renderers, and this factory runs again whenever the widget is rebuilt.
      const clickable = mouseIsAvailable(tui);
      return (
        createImagePreview(images, theme, {
          inline: settings.inlinePreview,
          frame: settings.frameImages,
          // Fullscreen paints images after the text, so the frame can close
          // around the picture; regular mode cannot (the bars would be drawn
          // over it), so its picture rows keep the gap.
          closed: isFullscreenMode(),
          maxWidthCells: settings.imageCells,
          title: images.length === 1 ? "Image ready to send" : `${images.length} images ready to send`,
          removeHint: clickable
            ? "right click on the image to remove"
            : "delete the marker in the draft, or /paste-remove <n>",
          onRemove: clickable ? (image) => removePendingImage(state, ctx, image) : undefined,
        }) ?? { render: () => [], invalidate: () => {} }
      );
    },
    { placement: "aboveEditor" },
  );
}

/**
 * The key that actually reaches this extension, given the terminal.
 *
 * `app.clipboard.pasteImage` is bound to both `ctrl+v` and `alt+v` on Windows
 * and WSL (`keybindings.js:63`). The problem is upstream of the keybinding:
 * terminals that map `ctrl+v` to their own paste action consume the key, and no
 * byte ever arrives — Windows Terminal does this by default, and the binding
 * lives in its `settings.json`. Measured against this machine's config, which
 * contains `{"id":"User.paste","keys":"ctrl+v"}`. Nothing in the extension can
 * change that, so the useful thing is to say which key works.
 *
 * `WT_SESSION` is the reliable marker for "running under Windows Terminal",
 * including when it hosts a distribution that also sets `TERM_PROGRAM`.
 */
export function pasteKeyHint(env: NodeJS.ProcessEnv = process.env): string {
  const windowsTerminal = Boolean(env.WT_SESSION);
  const wezterm = (env.TERM_PROGRAM ?? "").toLowerCase() === "wezterm" || Boolean(env.WEZTERM_PANE);
  if (windowsTerminal) {
    return "alt+v (Windows Terminal takes ctrl+v for its own paste; also /paste)";
  }
  if (wezterm) {
    return "ctrl+v (or alt+v; /paste works too)";
  }
  return "ctrl+v (alt+v and /paste also work)";
}

/**
 * Whether the renderer currently draws widgets that can receive mouse input.
 *
 * `TuiAltScreen.mode` is `"fullscreen"` and `TuiMainScreen.mode` is
 * `"regular"`; both expose it as a readonly property of `TUI`. Structural
 * access rather than an `instanceof`: the TUI object pi hands to a widget
 * factory comes from pi's own pi-tui copy, which is not the same module
 * instance an extension sees.
 */
export function mouseIsAvailable(tui: unknown): boolean {
  const mode = (tui as { mode?: unknown } | null)?.mode;
  return mode === "fullscreen";
}

/**
 * Remove one queued image by id, taking its marker out of the draft.
 *
 * Shared by the `✕` click and by `/paste-remove`, so both routes leave the
 * editor and the queue in exactly the same state. The draft is only rewritten
 * when the marker is still in it: clicking `✕` on an image whose marker the
 * user already deleted must not touch the text.
 */
function removePendingImage(state: SessionState, ctx: ExtensionContext, image: PendingImage): void {
  state.queue.drop([image.id]);
  const draft = ctx.ui.getEditorText();
  const next = removeMarkerFromText(draft, image.marker);
  if (next !== null) {
    state.lastDraft = next;
    ctx.ui.setEditorText(next);
  }
  refreshPreviewWidget(state, ctx);
  // After the refresh, deliberately: removing the last image empties the queue
  // and `refreshPreviewWidget` clears the status along with the widget, so the
  // confirmation would be wiped if it were written first. The footer is used
  // rather than `notify` because an info notification lands in the chat log
  // and would stay there for the rest of the session. See `flashStatus`.
  flashStatus(ctx, `removed ${image.marker}`);
}

/**
 * Keep the queue in step with the draft when the user edits a marker away.
 *
 * Deleting `[Image #2]` by hand is the most natural way to drop an image, and
 * without this the preview would keep showing it until the next submit — the
 * widget would be describing something that is no longer going to be sent.
 *
 * A marker that is *partially* deleted is not treated as gone: while the user
 * is mid-keystroke the text holds `[Image #1`, which no longer matches, and
 * forgetting the image then would make a plain backspace-and-retype lose the
 * attachment. So an image is dropped only when its marker is absent while the
 * text contains neither that marker nor a truncated prefix of it.
 *
 * Runs on every keystroke, so it does nothing until the draft actually changes
 * and can only shrink the queue (a typed-in marker cannot resurrect an image,
 * which is right: re-typing a number is not how anyone means to re-attach).
 */
function syncQueueWithDraft(state: SessionState, ctx: ExtensionContext, text: string): void {
  if (text === state.lastDraft) return;
  state.lastDraft = text;
  if (state.queue.size === 0) return;

  const pending = state.queue.all();
  const matched = new Set(state.queue.match(text).map((image) => image.id));
  if (matched.size === pending.length) return;

  const gone = pending.filter(
    (image) => !matched.has(image.id) && !isMarkerBeingEdited(text, image.marker),
  );
  if (gone.length === 0) return;
  state.queue.drop(gone.map((image) => image.id));
  refreshPreviewWidget(state, ctx);
}

/**
 * Whether `text` holds a truncated prefix of `marker`, i.e. the user is in the
 * middle of deleting it.
 *
 * Two guards, both load-bearing (measured against the alternatives):
 *
 * - A marker that is fully present is not "being edited". Without this the
 *   function reports true for its own input, because the marker contains every
 *   one of its prefixes — which would pin an image that is plainly still there.
 * - Only prefixes of at least {@link MIN_PREFIX_LENGTH} characters count. At
 *   two characters the prefix of `[Image #1]` is `[I`, and prose such as
 *   "[I am writing" would then keep every image in the draft alive forever.
 *   `[Image #` is specific enough to occur by accident only when the user is
 *   actually editing a marker.
 */
export function isMarkerBeingEdited(text: string, marker: string): boolean {
  if (text.includes(marker)) return false;
  for (let length = marker.length - 1; length >= MIN_PREFIX_LENGTH; length -= 1) {
    if (text.includes(marker.slice(0, length))) return true;
  }
  return false;
}

/** Shortest marker prefix treated as "mid-edit": `[Image #`. */
const MIN_PREFIX_LENGTH = 8;

// ── Paste key ──────────────────────────────────────────────────────────────

/**
 * Install the paste key on the editor.
 *
 * `ctrl+v` in pi is `app.clipboard.pasteImage`, handled inside `CustomEditor`
 * **before** the editor sees the byte (custom-editor.js:75). An extension
 * shortcut for `ctrl+v` would be shadowed by it — pi's reserved-keybinding list
 * does not include `app.clipboard.pasteImage`, so the extension registration
 * *would* win, but at the cost of a permanent shortcut-conflict warning and of
 * every other consumer of that key. Replacing the editor and overriding
 * `onPasteImage` inherits pi's own dispatch instead: no conflict, no
 * keybindings.json edit, and the built-in action is replaced rather than
 * raced.
 *
 * A custom editor is only installed when the setting asks for it; otherwise
 * pi's own paste (which inserts a temp file path) stays in place.
 */
function installPasteKey(
  state: SessionState,
  ctx: ExtensionContext,
  readers: Pick<ClipboardExtensionOptions, "read" | "environment" | "windows">,
): void {
  const settings = loadSettings();
  if (!settings.claimPasteKey) {
    // Only tear down an editor this extension installed: clearing the slot
    // unconditionally would delete another extension's custom editor, and the
    // user asked to give the *paste key* back, not to reset the editor.
    const installed = ctx.ui.getEditorComponent() as MarkedFactory | undefined;
    if (installed?.[OWN_EDITOR_FACTORY]) ctx.ui.setEditorComponent(undefined);
    return;
  }

  // Unwrap our own previous layer: without this, every `/new`, `/resume`, and
  // `/reload` adds a wrapper around the previous session's wrapper, and the
  // chain grows for the life of the process (see OWN_EDITOR_FACTORY).
  const installed = ctx.ui.getEditorComponent() as MarkedFactory | undefined;
  const previous = installed?.[OWN_EDITOR_FACTORY] ? undefined : (installed as EditorFactory | undefined);

  const factory: MarkedFactory = (tui, theme, keybindings) => {
    const editor = previous
      ? previous(tui, theme, keybindings)
      : new CustomEditor(tui, theme, keybindings);
    // `CustomEditor.onPasteImage` is what pi's own `ctrl+v` calls, so replacing
    // it inherits pi's dispatch (including its autocomplete guard) instead of
    // racing a second registration for the same key. A foreign editor that does
    // not descend from CustomEditor has no such hook; the terminal listener
    // below covers that case.
    if (editor instanceof CustomEditor) {
      editor.onPasteImage = () => {
        void performPaste(state, ctx, readers);
      };
    }
    // Live removal: when the user deletes a marker, drop that image from the
    // queue so the preview stops advertising something that will not be sent.
    // Chained rather than replaced, because pi wires `onChange` to its own
    // border-colour refresh and a foreign editor may have set its own.
    const inheritedOnChange = editor.onChange;
    editor.onChange = (text: string) => {
      inheritedOnChange?.(text);
      syncQueueWithDraft(state, ctx, text);
    };
    return editor;
  };
  factory[OWN_EDITOR_FACTORY] = true;
  ctx.ui.setEditorComponent(factory);

  // The editor's `onPasteImage` is the primary route, but a foreign editor
  // (a vim-mode extension, say) may not inherit CustomEditor and then the key
  // would be swallowed with no handler. This listener sees the raw byte before
  // Our editor's `onPasteImage` is the primary route, but it only exists when
  // the editor pi ends up using is a `CustomEditor` of the same module: a
  // foreign editor (a vim-mode extension, say) replaces the hook and the key
  // would be swallowed with no handler. This listener sees the raw bytes
  // before the editor, so the key works regardless of what is installed.
  //
  // It also carries `alt+v`, for terminals that consume `ctrl+v` themselves
  // (Windows Terminal is the documented case; on a native Wayland desktop a
  // terminal-level paste binding does the same). `alt+v` is not bound by pi or
  // by any editor action, so it can be claimed unconditionally without racing
  // the editor, and it is what every hint promises as the fallback key.
  if (!state.terminalListenerInstalled) {
    state.terminalListenerInstalled = true;
    state.removeTerminalListener = ctx.ui.onTerminalInput((data) => {
      const current = state.ctx;
      if (!current) return undefined;
      const altV = isAltV(data);
      if (!altV && !isCtrlV(data)) return undefined;
      // Our own editor already turns ctrl+v into the same paste; letting the
      // byte through as well would paste twice. A foreign editor has no such
      // hook, so ctrl+v is handled here rather than dropped.
      if (!altV) {
        const installed = current.ui.getEditorComponent() as MarkedFactory | undefined;
        if (installed?.[OWN_EDITOR_FACTORY]) return undefined;
      }
      void performPaste(state, current, readers);
      return { consume: true };
    });
  }
}

/** Whether a raw input chunk is ctrl+v in any encoding pi may hand over. */
export function isCtrlV(data: string): boolean {
  if (data === "\u0016") return true;
  // Kitty protocol: CSI 118 ; 5 u  (unicode codepoint 118 = 'v', modifier 5 = ctrl)
  if (data === "\u001b[118;5u") return true;
  // xterm modifyOtherKeys: CSI 27 ; 5 ; 118 ~
  if (data === "\u001b[27;5;118~") return true;
  return false;
}

/** Whether a raw input chunk is alt+v, the fallback paste key. */
export function isAltV(data: string): boolean {
  // Legacy encoding: ESC followed by the character (pi-tui matches this as alt+v).
  if (data === "\u001bv") return true;
  // Kitty protocol, modifier 3 = alt.
  if (data === "\u001b[118;3u") return true;
  // xterm modifyOtherKeys: CSI 27 ; 3 ; 118 ~
  if (data === "\u001b[27;3;118~") return true;
  return false;
}

// ── Submit hook ────────────────────────────────────────────────────────────

/**
 * Attach queued images to the prompt being submitted.
 *
 * This is the only place images enter the session. It matches markers against
 * the draft, so:
 * - a paste that the user deleted sends nothing (the marker is gone),
 * - a draft with no markers is untouched (returns `continue`, so other input
 *   handlers still run),
 * - markers are attached in the order they appear in the draft.
 */
async function attachImagesForSubmit(
  state: SessionState,
  pi: ExtensionAPI,
  event: { text: string },
): Promise<{ action: "continue" } | { action: "transform"; text: string; images: Array<{ type: "image"; data: string; mimeType: string }> }> {
  if (state.queue.size === 0) return { action: "continue" };
  const matched = state.queue.match(event.text);
  if (matched.length === 0) {
    // The draft has no markers left — the user deleted them, or replaced the
    // text entirely. Dropping the queue keeps a later submit from attaching an
    // image that is no longer referenced.
    state.queue.drop();
    const ctx = state.ctx;
    if (ctx) refreshPreviewWidget(state, ctx);
    return { action: "continue" };
  }

  // Record what was sent before clearing, so the transcript entry survives the
  // submit even if a later step throws. It is appended on the first provider
  // request (see `SessionState.pendingPreviews`), which is after pi added the
  // user's message, so it lands under it.
  const settings = loadSettings();
  if (settings.preview) {
    try {
      state.pendingPreviews.push(toSentPreviewData(matched));
    } catch {
      // A failure to record the preview must never drop the attachment.
    }
  }

  state.queue.drop(matched.map((image) => image.id));
  const ctx = state.ctx;
  if (ctx) refreshPreviewWidget(state, ctx);

  return {
    action: "transform",
    text: event.text,
    images: matched.map((image) => ({
      type: "image" as const,
      data: image.base64,
      mimeType: image.mimeType,
    })),
  };
}

// ── Clipboard history command ──────────────────────────────────────────────

const HISTORY_ENTRY = "entry";

/**
 * The Win+V picker.
 *
 * Implemented on `ctx.ui.custom` rather than `select` because text entries need
 * a preview line that `select` cannot show, and because picking must return
 * *content*, not a string the caller then re-reads. The list is rebuilt from the
 * daemon on open; history changes constantly and a cached list would offer
 * entries that are gone.
 */
async function runHistoryPicker(
  state: SessionState,
  ctx: ExtensionContext,
  readers: Pick<ClipboardExtensionOptions, "read" | "environment" | "windows" | "history" | "historyPick">,
): Promise<void> {
  const plan = planBackends(readers.environment ?? environmentNow());
  if (!loadSettings().history) {
    // The picker is off by setting, which is different from unreachable: say so
    // and name the switch instead of implying the platform is at fault.
    ctx.ui.notify(
      "Clipboard history is disabled. Turn it on with /clipboard history=true",
      "info",
    );
    return;
  }
  if (!plan.history) {
    ctx.ui.notify(
      plan.wsl
        ? "Windows clipboard history is not reachable from here (interop or history is off)."
        : "Windows clipboard history only exists on WSL.",
      "warning",
    );
    return;
  }

  const loadHistory = readers.history ?? readClipboardHistory;
  const pick = readers.historyPick ?? readHistoryEntry;
  const entries = await loadHistory({ environment: readers.environment ?? environmentNow(), windows: readers.windows });
  if (entries.length === 0) {
    ctx.ui.notify(
      "No clipboard history entries. Turn on clipboard history in Windows Settings → System → Clipboard.",
      "info",
    );
    return;
  }

  const chosen = await ctx.ui.custom<HistoryEntry | null>((tui, theme, _keybindings, done) => {
    // Imported lazily so the picker's component dependency stays off the paste
    // path, which must keep working even if pi-tui's component surface changes.
    return new HistoryList(entries, theme, (entry) => done(entry));
  });

  if (!chosen) return;

  try {
    const payload = await pick(chosen.index, {
      environment: readers.environment ?? environmentNow(),
      windows: readers.windows,
    });
    if (!payload) {
      ctx.ui.notify("That clipboard history entry is no longer available.", "warning");
      return;
    }
    await applyPayload(state, ctx, payload);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Could not restore that entry: ${message}`, "warning");
  }
}

/**
 * The list component. Kept in this module because it is 40 lines and splitting
 * it out would mean exporting a type nothing else uses.
 */
class HistoryList {
  private readonly entries: HistoryEntry[];
  private readonly theme: RendererTheme;
  private readonly done: (entry: HistoryEntry) => void;
  private selected = 0;

  constructor(
    entries: HistoryEntry[],
    theme: RendererTheme,
    done: (entry: HistoryEntry) => void,
  ) {
    this.entries = entries;
    this.theme = theme;
    this.done = done;
  }

  invalidate(): void {
    // Nothing cached.
  }

  render(width: number): string[] {
    const lines: string[] = [];
    lines.push(this.theme.bold?.("Windows clipboard history") ?? "Windows clipboard history");
    lines.push(this.theme.fg("dim", "↑/↓ move · enter paste · esc cancel"));
    lines.push("");
    const visible = Math.min(this.entries.length, 12);
    const start = Math.max(0, Math.min(this.selected - 6, this.entries.length - visible));
    for (let offset = 0; offset < visible; offset += 1) {
      const index = start + offset;
      const entry = this.entries[index];
      if (!entry) continue;
      const marker = index === this.selected ? this.theme.fg("accent", "❯ ") : "  ";
      const kind = entry.kind === "image" ? "[image]" : entry.kind === "text" ? "[text] " : "[other]";
      const text = entry.kind === "text" ? entry.preview : entry.preview || "image";
      const clipped = text.length > Math.max(10, width - 16) ? `${text.slice(0, Math.max(10, width - 19))}…` : text;
      lines.push(`${marker}${this.theme.fg("dim", kind)} ${clipped}`);
    }
    if (this.entries.length > visible) {
      lines.push(this.theme.fg("dim", `  ${this.entries.length - visible} more…`));
    }
    return lines;
  }

  handleInput(data: string): void {
    if (data === "\u001b[A" || data === "k") {
      this.selected = Math.max(0, this.selected - 1);
      return;
    }
    if (data === "\u001b[B" || data === "j") {
      this.selected = Math.min(this.entries.length - 1, this.selected + 1);
      return;
    }
    if (data === "\r" || data === "\n") {
      const entry = this.entries[this.selected];
      if (entry) this.done(entry);
      return;
    }
    if (data === "\u001b") {
      this.done({ index: -1, kind: "other", preview: "" });
    }
  }
}

// ── Registration ───────────────────────────────────────────────────────────

export default function piClipboard(pi: ExtensionAPI, options: ClipboardExtensionOptions = {}): void {
  const state: SessionState = {
    ctx: null,
    queue: createPasteQueue(),
    busy: false,
    terminalListenerInstalled: false,
    removeTerminalListener: null,
    removeChangeListener: null,
    lastDraft: "",
    pendingPreviews: [],
    lastTui: null,
  };

  // The Windows bridge is created once per process: the daemon is expensive to
  // start and is shared by every session.
  const environment = options.environment ?? environmentNow();
  const plan = planBackends(environment);
  const windows = options.windows ?? (plan.order[0] === "windows-bridge" ? createWindowsBridge() : undefined);
  const readers: ClipboardExtensionOptions = {
    ...options,
    windows,
    environment,
  };

  // Register the transcript renderer once, at factory time: it is a property of
  // the renderer registry, not of a session.
  //
  // In fullscreen the picture is deliberately not drawn: pi's alt-screen
  // renderer deletes the image placement every frame and re-places it from a
  // cache whose data it no longer has, so the entry would be blank rows (see
  // `pi-mode.ts`). The caption still says which image and its dimensions; the
  // pending preview, which is rebuilt for each paste, keeps drawing.
  pi.registerEntryRenderer(SENT_PREVIEW_ENTRY, (entry, _options, theme) =>
    renderSentPreview(entry.data as ReturnType<typeof toSentPreviewData>, theme, {
      inline: loadSettings().inlinePreview,
      frame: loadSettings().frameImages,
      closed: isFullscreenMode(),
      maxWidthCells: loadSettings().imageCells,
    }),
  );

  pi.on("session_start", async (_event, ctx) => {
    // pi re-fires session_start on `/reload` without a `session_shutdown`, and
    // it clears extension terminal-input listeners itself when it does. The
    // flag has to be reset here or the fallback paste route stays dead for the
    // rest of the process, silently, because the listener it believes is
    // installed was removed underneath it.
    if (state.terminalListenerInstalled) {
      state.removeTerminalListener?.();
      state.removeTerminalListener = null;
      state.terminalListenerInstalled = false;
    }
    if (state.removeChangeListener) {
      state.removeChangeListener();
      state.removeChangeListener = null;
    }
    closeSessionState(state);
    state.ctx = ctx;

    // Warm the daemon in the background so the first paste is instant. Failure
    // is silent: the paste path reports the real error if there is one.
    if (plan.order[0] === "windows-bridge" && windows) {
      // The mirror setting is pushed once the host is up; both are background
      // work, and a failure here must not delay `session_start`.
      void windows.warm().then(() => applyMirrorSetting(windows));
    }

    installPasteKey(state, ctx, readers);

    // A terminal that cannot draw images still gets the summary; say so once so
    // the user knows what to expect rather than wondering why there is no
    // picture.
    if (loadSettings().preview && !terminalSupportsImages()) {
      ctx.ui.notify("pi-clipboard: this terminal does not support inline images; previews are text only.", "info");
    }
  });

  pi.on("session_shutdown", () => {
    state.removeTerminalListener?.();
    state.removeTerminalListener = null;
    state.terminalListenerInstalled = false;
    state.removeChangeListener?.();
    state.removeChangeListener = null;
    closeSessionState(state);
    state.ctx = null;
  });

  // The submit hook. Registered at factory scope so it exists even before
  // `session_start`; it reads `state.queue`, which is empty until a paste.
  pi.on("input", async (event) => {
    if (event.source === "extension") return { action: "continue" as const };
    if (state.queue.size === 0) return { action: "continue" as const };
    return attachImagesForSubmit(state, pi, event);
  });

  // The attachment recorded at submit becomes a transcript entry once the
  // provider request is prepared, by which point pi has appended the user's
  // message to the chat. The two hooks cannot be merged: the input transform
  // runs before the message exists. `turn_start` was tried and is still too
  // early; `before_provider_request` is the first point the message is there.
  pi.on("before_provider_request", () => {
    const pending = state.pendingPreviews;
    if (pending.length === 0) return;
    state.pendingPreviews = [];
    for (const data of pending) {
      try {
        pi.appendEntry(SENT_PREVIEW_ENTRY, data);
      } catch {
        // The image is still attached to the message; only the preview is lost.
      }
    }
  });

  // A manual paste, for terminals that swallow ctrl+v (some multiplexers) and
  // for users who rebind the key.
  pi.registerCommand("paste", {
    description: "Paste an image, files, or text from the clipboard",
    handler: async (_args, ctx) => {
      if (!state.ctx) state.ctx = ctx;
      await performPaste(state, ctx, readers);
    },
  });

  pi.registerCommand("paste-remove", {
    description: "Remove a pasted image from the draft (no argument lists them)",
    handler: async (args, ctx) => {
      if (!state.ctx) state.ctx = ctx;
      const pending = state.queue.all();
      if (pending.length === 0) {
        ctx.ui.notify("No pasted images to remove.", "info");
        return;
      }

      const argument = args.trim();
      if (!argument) {
        const listing = pending
          .map((image, position) => {
            const dimensions = image.width && image.height ? ` ${image.width}×${image.height}` : "";
            return `  ${position + 1}. ${image.marker}${dimensions}`;
          })
          .join("\n");
        ctx.ui.notify(
          `Pasted images:\n${listing}\n\nRemove with: /paste-remove <number>  (or delete the marker in the draft)`,
          "info",
        );
        return;
      }

      if (argument === "all") {
        const draft = ctx.ui.getEditorText();
        let next = draft;
        for (const image of pending) {
          next = removeMarkerFromText(next, image.marker) ?? next;
        }
        state.queue.drop();
        state.lastDraft = next;
        ctx.ui.setEditorText(next);
        refreshPreviewWidget(state, ctx);
        // The footer for the same reason as a single removal: an info
        // notification would add a permanent line to the chat transcript.
        flashStatus(ctx, `removed ${pending.length} pasted image${pending.length === 1 ? "" : "s"}`);
        return;
      }

      const position = Number.parseInt(argument, 10);
      if (!Number.isFinite(position) || position < 1 || position > pending.length) {
        ctx.ui.notify(`Pick a number between 1 and ${pending.length}.`, "warning");
        return;
      }
      const target = pending[position - 1];
      if (!target) return;
      // Same code path as the `✕` click: one removal behaviour, two triggers.
      removePendingImage(state, ctx, target);
    },
  });

  pi.registerCommand("paste-history", {
    description: "Pick an entry from the Windows clipboard history (WSL)",
    handler: async (_args, ctx) => {
      if (!state.ctx) state.ctx = ctx;
      await runHistoryPicker(state, ctx, readers);
    },
  });

  pi.registerCommand("clipboard", {
    description: "Show or change pi-clipboard settings",
    handler: async (args, ctx) => {
      const current = loadSettings();
      const argument = args.trim();
      if (!argument) {
        ctx.ui.notify(
          [
            `pi-clipboard: ${plan.description}`,
            `attachImages=${current.attachImages} attachImagePaths=${current.attachImagePaths} preview=${current.preview} inlinePreview=${current.inlinePreview} frameImages=${current.frameImages} imageCells=${current.imageCells} history=${current.history} claimPasteKey=${current.claimPasteKey} mirrorClipboard=${current.mirrorClipboard}`,
            "Change with: /clipboard attachImages=false",
          ].join("\n"),
          "info",
        );
        return;
      }
      const [key, rawValue] = argument.split(/[= ]/, 2);
      const known = ["attachImages", "attachImagePaths", "preview", "inlinePreview", "frameImages", "imageCells", "history", "claimPasteKey", "mirrorClipboard"] as const;
      if (!key || !known.includes(key as (typeof known)[number])) {
        ctx.ui.notify(`Unknown setting. Known: ${known.join(", ")}`, "warning");
        return;
      }
      if (rawValue !== "true" && rawValue !== "false") {
        ctx.ui.notify("Value must be true or false.", "warning");
        return;
      }
      updateSetting(key as (typeof known)[number], rawValue === "true");
      if (key === "mirrorClipboard") {
        // Takes effect immediately: the watcher lives in the resident host, so
        // a protocol command is enough and no restart is needed. Saying so
        // matters, because every other key here needs a /reload.
        await applyMirrorSetting(windows);
        ctx.ui.notify(
          `mirrorClipboard is now ${rawValue} — applied to the running host.${
            loadSettings().mirrorClipboard && !windows ? " (no Windows bridge on this machine)" : ""
          }`,
          "info",
        );
        return;
      }
      ctx.ui.notify(`${key} is now ${rawValue}. Run /reload to reinstall the paste key.`, "info");
    },
  });

  // A small diagnostic command: the fastest way to answer "why did my paste do
  // nothing" without reading the source.
  pi.registerCommand("clipboard-doctor", {
    description: "Show which clipboard backends are available on this machine",
    handler: async (_args, ctx) => {
      const lines: string[] = [`pi-clipboard ${extensionVersion()}`];
      lines.push(`Platform: ${plan.description}`);
      lines.push(`Backend order: ${plan.order.join(" → ")}`);
      lines.push(`Clipboard history: ${plan.history ? "available" : "not available"}`);
      lines.push(`Inline images: ${terminalSupportsImages() ? "yes" : "no (text previews)"}`);
      if (isFullscreenMode()) {
        lines.push("TUI mode: fullscreen");
      } else {
        lines.push("TUI mode: regular");
      }
      lines.push(
        `Preview clicks: ${
          mouseIsAvailable(state.lastTui)
            ? "yes (right click removes)"
            : "no (needs fullscreen mode and a pasted image)"
        }`,
      );
      lines.push(`Paste key: ${pasteKeyHint()}`);
      if (process.platform === "linux") {
        for (const tool of ["wl-paste", "xclip", "xsel", "xdotool"]) {
          lines.push(`${tool}: ${(await commandExists(tool)) ? "found" : "missing"}`);
        }
      }
      if (windows) {
        // Which host answered is the difference between a 0.4 s and a 2 s
        // first paste, and it is the first thing to check when the compiled
        // host was expected but PowerShell is in use.
        const daemon = (windows as { host?: () => string | null }).host?.() ?? null;
        lines.push(`Host: ${daemon ?? "not started"}${daemon === "powershell" ? " (compiled host unavailable)" : ""}`);
        try {
          const history = await (readers.history ?? readClipboardHistory)({
            environment,
            windows,
          });
          lines.push(`History entries: ${history.length}`);
        } catch (error) {
          lines.push(`History: ${error instanceof Error ? error.message : String(error)}`);
        }
        lines.push(
          `History mirror: ${loadSettings().mirrorClipboard ? "on" : "off"}${
            daemon === "powershell" ? " (needs the compiled host)" : ""
          }`,
        );
      }
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}

export { isCtrlV as isCtrlVForTests, isAltV as isAltVForTests };
