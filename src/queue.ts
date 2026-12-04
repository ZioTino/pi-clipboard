/**
 * The pending-image queue: the bridge between "an image is on the clipboard"
 * and "the message that gets sent has an image on it".
 *
 * pi's extension surface has no way to attach an image to a draft. There is
 * `ctx.ui.pasteToEditor(text)`, `setEditorText`, and `getEditorText`, and the
 * `input` event, which can *transform* a prompt that already exists. So the
 * mechanism has to be:
 *
 * 1. on `ctrl+v`, read the clipboard, keep the bytes, and insert a visible
 *    marker token into the editor (`[Image #1]`);
 * 2. on submit, the `input` event looks for those tokens and returns
 *    `action: "transform"` with the images attached.
 *
 * The marker is the whole contract. It is plain text, so the user can delete it
 * to drop the attachment or move it to attach the image at another position in
 * the message. What cannot be supported is partial deletion: the queue is
 * matched by exact token, so `[Image #1` (no closing bracket) is not a match
 * and the image is dropped — which is the honest reading of an edit that broke
 * the token.
 *
 * The queue is per session, never module scope: pi caches the extension module
 * but re-invokes the factory for every session, and a subagent runs its own
 * session in the same process. Module-level state would let one session's
 * shutdown clear another's pending images (pi-archimedes/image-paste had
 * exactly that bug, issue #156).
 */

import { randomUUID } from "node:crypto";

import type { ClipboardImage, PendingImage } from "./types.ts";
import { readPngSize } from "./image-format.ts";

export interface PasteQueue {
  /** Attach an image and return the marker that was inserted for it. */
  add(image: ClipboardImage): PendingImage;
  /** Which queued images the given draft still references, in draft order. */
  match(text: string): PendingImage[];
  /**
   * Drop every image, or only the given ids.
   *
   * Called after a successful submit with the images that were sent, so a
   * second submit of an edited draft does not re-attach them.
   */
  drop(ids?: readonly string[]): void;
  /** Everything currently queued, newest last. */
  all(): readonly PendingImage[];
  get size(): number;
}

/**
 * The marker format.
 *
 * Square brackets with an index: short enough not to dominate a draft, visually
 * distinct from prose, and a single token so the editor's word motions and
 * backspace treat it as a unit. `#` is there to make accidental collisions with
 * real prose implausible — a user writing "[Image 1]" by hand is possible,
 * "[Image #1]" much less so, and the index keeps it unique within a draft.
 */
export function markerFor(index: number): string {
  return `[Image #${index}]`;
}

/**
 * The number in a marker string: `"[Image #7]"` → `7`, or `undefined`.
 *
 * Markers are the only place the number is stored, so anything that wants to
 * label an image with the same number uses this rather than its own position in
 * a list — those two numbers diverge as soon as a second turn starts, which is
 * exactly the bug this exists to prevent.
 */
export function markerNumber(marker: string): number | undefined {
  const match = /^\[Image #(\d+)\]$/.exec(marker);
  if (!match) return undefined;
  const value = Number.parseInt(match[1] ?? "", 10);
  return Number.isFinite(value) ? value : undefined;
}

const MARKER_PATTERN = /\[Image #(\d+)\]/g;

/** All marker indices present in a draft, in order of appearance. */
export function markersIn(text: string): number[] {
  const found: number[] = [];
  MARKER_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKER_PATTERN.exec(text)) !== null) {
    const index = Number.parseInt(match[1] ?? "", 10);
    if (Number.isFinite(index)) found.push(index);
  }
  return found;
}

export function createPasteQueue(): PasteQueue {
  /** Indexed by marker number, so a deleted-and-retyped marker still resolves. */
  const byIndex = new Map<number, PendingImage>();
  let nextIndex = 1;

  return {
    add(image: ClipboardImage): PendingImage {
      // Numbers are monotonic for the life of the session and are never reused,
      // even after the image is sent. Reuse looks tidier but is worse in
      // practice: pasting one image, sending it, and pasting another would put
      // `[Image #1]` in two different user messages for two different pictures,
      // which makes a scrolled-back transcript actively misleading. A long
      // session drifting to `[Image #12]` costs nothing by comparison.
      const index = nextIndex;
      nextIndex += 1;

      const size = readPngSize(image.bytes);
      const pending: PendingImage = {
        id: randomUUID(),
        marker: markerFor(index),
        base64: Buffer.from(image.bytes).toString("base64"),
        mimeType: image.mimeType,
        bytes: image.bytes,
        width: size?.width,
        height: size?.height,
        source: image.source,
      };
      byIndex.set(index, pending);
      return pending;
    },

    match(text: string): PendingImage[] {
      const seen = new Set<string>();
      const matched: PendingImage[] = [];
      // Draft order, not queue order: if the user moved a marker, the image
      // should attach where the marker is, and providers that pair positions
      // with text rely on the array following the text.
      for (const index of markersIn(text)) {
        const pending = byIndex.get(index);
        if (!pending || seen.has(pending.id)) continue;
        seen.add(pending.id);
        matched.push(pending);
      }
      return matched;
    },

    drop(ids?: readonly string[]): void {
      if (!ids) {
        byIndex.clear();
        // `nextIndex` is deliberately not reset: see `add`.
        return;
      }
      const remove = new Set(ids);
      for (const [index, pending] of byIndex) {
        if (remove.has(pending.id)) byIndex.delete(index);
      }
    },

    all(): readonly PendingImage[] {
      return [...byIndex.values()].sort((a, b) => {
        const left = Number.parseInt(a.marker.replace(/\D/g, ""), 10);
        const right = Number.parseInt(b.marker.replace(/\D/g, ""), 10);
        return left - right;
      });
    },

    get size(): number {
      return byIndex.size;
    },
  };
}

/**
 * Remove one queued image, and the marker for it, from a draft.
 *
 * Removal is a two-sided operation: the queue forgets the image, and the text
 * loses its marker. Doing only the first would leave `[Image #2]` in the draft,
 * which the submit hook would then fail to resolve — the message would still
 * read as if an image were attached. So the marker is stripped here, and this
 * is the only place either side is changed by the user directly.
 *
 * The surrounding whitespace a paste added is folded in, so removing the only
 * image from `"look at [Image #1] this"` gives `"look at this"` rather than
 * `"look at  this"`.
 *
 * Returns the new draft, or `null` when the marker was not present (the user
 * already deleted it by hand), in which case the caller should drop the image
 * without rewriting the editor.
 */
export function removeMarkerFromText(text: string, marker: string): string | null {
  const index = text.indexOf(marker);
  if (index < 0) return null;

  let start = index;
  let end = index + marker.length;

  // A paste inserts `marker + " "`, so the space after it belongs to the marker
  // and goes with it. That is what makes `"look at [Image #1] this"` become
  // `"look at this"` rather than `"look at  this"`.
  if (text[end] === " ") {
    end += 1;
  } else if (end === text.length && text[start - 1] === " ") {
    // Nothing follows the marker, so the space that separated it from the
    // preceding word is now trailing. Drop it, otherwise removing the last
    // image leaves the cursor floating one cell right of the text.
    start -= 1;
  }

  return text.slice(0, start) + text.slice(end);
}
