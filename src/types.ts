/**
 * Types shared across the clipboard backends, the paste handler, and the
 * renderer.
 *
 * The shape is deliberately flat: a clipboard read produces one of exactly
 * three things (image bytes, file paths, text) and the paste handler decides
 * what to do with it. Keeping the union explicit is what stops the
 * "image won, but also insert the path" class of bug.
 */

/** A decoded image plus the MIME type the bytes are actually in. */
export interface ClipboardImage {
  /** Raw encoded bytes, exactly as the backend produced them. */
  bytes: Uint8Array;
  /** Base MIME type, lowercase, without parameters (`image/png`). */
  mimeType: string;
  /**
   * Where the bytes came from. Purely diagnostic: it shows up in the log and
   * in the status line after a paste, so a broken backend is identifiable
   * without attaching a debugger.
   */
  source: ClipboardSource;
}

/** Backend identifiers, most specific first within each platform. */
export type ClipboardSource =
  | "windows-bridge"
  | "windows-history"
  | "windows-powershell"
  | "wl-paste"
  | "xclip"
  | "xsel"
  | "pbpaste"
  | "osascript"
  | "native"
  /** The clipboard text was a path to an image file on disk. */
  | "file-path";

/** What a backend can do, so the caller can pick one without probing. */
export interface BackendCapabilities {
  image: boolean;
  text: boolean;
  files: boolean;
  history: boolean;
}

/**
 * A single clipboard read.
 *
 * `null` means the clipboard answered and had nothing of that kind — an empty
 * clipboard is not an error and must not be reported as one. A thrown error
 * means no backend could answer at all, which is a real failure the user needs
 * to see (missing helper, broken display, inaccessible Windows interop).
 */
export type ClipboardPayload =
  | { kind: "image"; image: ClipboardImage }
  | { kind: "files"; paths: string[] }
  | { kind: "text"; text: string };

/** One entry from the Windows clipboard history (Win+V). */
export interface HistoryEntry {
  /** Position in the history, 0 = most recent. Stable for one listing only. */
  index: number;
  kind: "image" | "text" | "other";
  /** First line(s) of a text entry, for the picker; empty for images. */
  preview: string;
  /** Pixel dimensions, filled in lazily for image entries. */
  width?: number;
  height?: number;
}

/**
 * An image read from the clipboard but not yet submitted.
 *
 * `base64` is what pi's message content wants; `bytes` is kept so the preview
 * component and the submit path never re-decode a data URL. `marker` is the
 * literal text inserted into the editor, and the only link between the draft
 * and the attachment — the submit hook matches on it.
 */
export interface PendingImage {
  id: string;
  marker: string;
  base64: string;
  mimeType: string;
  bytes: Uint8Array;
  /** Pixel size, when the backend or the PNG header could tell us. */
  width?: number;
  height?: number;
  source: ClipboardSource;
}
