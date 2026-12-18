import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { removeMarkerFromText } from "../src/queue.ts";
import { isMarkerBeingEdited } from "../src/index.ts";

// The preview's edge follows pi-tidy's settings read from pi's real
// `settings.json`. Point the agent directory at an empty scratch directory:
// otherwise a developer's own `"userMessageStyle": "frame"` moves the content
// one cell right and these click coordinates land on the border instead.
process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-clipboard-removal-"));

/**
 * Removing an image is a two-sided edit: the queue forgets it and the draft
 * loses its marker. These cover the text side, which is the part users see.
 */

const M1 = "[Image #1]";
const M2 = "[Image #2]";

test("a marker is removed with the space a paste added", () => {
  assert.equal(removeMarkerFromText(`${M1} describe this`, M1), "describe this");
});

test("removing between two words leaves exactly one space", () => {
  // The paste added the space after the marker, so it leaves with it.
  assert.equal(removeMarkerFromText(`look at ${M1} this`, M1), "look at this");
});

test("a marker at the end leaves no trailing space", () => {
  assert.equal(removeMarkerFromText(`describe this ${M1}`, M1), "describe this");
  // No marker present is not "remove nothing and rewrite": the caller must be
  // told, so it can leave the editor (and the cursor) alone.
  assert.equal(removeMarkerFromText("describe this ", M1), null);
});

test("a marker on its own line leaves an empty draft", () => {
  assert.equal(removeMarkerFromText(`${M1} `, M1), "");
  assert.equal(removeMarkerFromText(M1, M1), "");
});

test("only the named marker goes", () => {
  const draft = `${M1} then ${M2}`;
  // Each paste contributed its own trailing space, so removing the first marker
  // takes that space and the next marker becomes the line start.
  assert.equal(removeMarkerFromText(draft, M1), `then ${M2}`);
  assert.equal(removeMarkerFromText(draft, M2), `${M1} then`);
});

test("an absent marker reports null so the caller does not rewrite the draft", () => {
  // The user already deleted it by hand: the queue still drops the image, but
  // rewriting the editor would move the cursor for no reason.
  assert.equal(removeMarkerFromText("nothing here", M1), null);
});

// ── mid-edit protection ────────────────────────────────────────────────────

test("a partially deleted marker is treated as being edited, not as gone", () => {
  // Deleting the closing bracket is the first keystroke of a removal; the image
  // must survive it in case the user types the bracket back.
  assert.equal(isMarkerBeingEdited("look [Image #1", M1), true);
  assert.equal(isMarkerBeingEdited("look [Image #", M1), true);
  // Below `[Image #` the text is no longer marker-shaped enough to distinguish
  // from prose (see the stray-bracket test), so the image is allowed to drop.
  // Losing an attachment on a deep backspace is the accepted trade.
  assert.equal(isMarkerBeingEdited("look [Im", M1), false);
});

test("a fully deleted marker is not being edited", () => {
  assert.equal(isMarkerBeingEdited("look at this", M1), false);
});

test("prose that merely starts like a marker does not count as editing", () => {
  // `[I` is a prefix of `[Image #1]`, so a two-character threshold would let
  // any sentence beginning "[I ..." pin every image in the draft forever. The
  // threshold is `[Image #`.
  assert.equal(isMarkerBeingEdited("an array [0]", M1), false);
  assert.equal(isMarkerBeingEdited("[I am writing", M1), false);
  assert.equal(isMarkerBeingEdited("[Image of a cat]", M1), false);
  // But a real mid-edit does.
  assert.equal(isMarkerBeingEdited("[Image #", M1), true);
});

test("a marker that is fully present is not being edited", () => {
  // Every marker contains all of its own prefixes; without the full-presence
  // guard this reports true and the image is never dropped.
  assert.equal(isMarkerBeingEdited(`look ${M1} here`, M1), false);
});

test("editing one marker does not protect another", () => {
  const draft = `${M1} and [Image #2`;
  assert.equal(isMarkerBeingEdited(draft, M2), true, "the second is mid-edit");
  assert.equal(isMarkerBeingEdited(draft, M1), false, "the first is intact");
});

/**
 * The `✕` control in the preview widget.
 *
 * Mouse input reaches a widget only in pi's fullscreen renderer (the regular
 * one never enables mouse reporting), so this is a second route to the same
 * removal, not a replacement for deleting the marker.
 */

import { createImagePreview } from "../src/preview.ts";
import type { PendingImage } from "../src/types.ts";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

const plainTheme = { fg: (_colour: string, text: string) => text, bold: (text: string) => text };

function pending(marker: string, id = marker): PendingImage {
  return {
    id,
    marker,
    base64: "iVBORw0KGgo=",
    mimeType: "image/png",
    bytes: new Uint8Array(),
    width: 10,
    height: 20,
    source: "windows-bridge",
  };
}

function clickAt(
  component: { handleMouse?: (event: TuiMouseEvent) => unknown } | undefined,
  y: number,
  lines: number,
  button: "left" | "right" = "right",
  x = 1,
) {
  return component?.handleMouse?.({
    type: "click",
    button,
    x,
    y,
    screenX: x,
    screenY: y,
    width: 60,
    height: lines,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

test("a right click on the caption removes that image, and only that image", () => {
  const removed: string[] = [];
  const images = [pending(M1, "a"), pending(M2, "b")];
  const preview = createImagePreview(images, plainTheme, {
    inline: false,
    title: "2 images ready to send",
    onRemove: (image) => removed.push(image.marker),
  });
  assert.ok(preview);
  const lines = preview.render(60);

  // Two images are tiles on one row: the captions share a line, so the click
  // has to name the tile's column as well as its row.
  const captionRow = lines.findIndex((line) => line.includes(M1));
  const firstX = (lines[captionRow] ?? "").indexOf(M1) + 1;
  const result = clickAt(preview, captionRow, lines.length, "right", firstX) as { handled?: boolean } | undefined;
  assert.equal(result?.handled, true);
  assert.deepEqual(removed, [M1]);

  // The second caption removes the second image, not whichever came first.
  const secondX = (lines[captionRow] ?? "").indexOf(M2) + 1;
  const secondResult = clickAt(preview, captionRow, lines.length, "right", secondX) as
    | { handled?: boolean }
    | undefined;
  assert.equal(secondResult?.handled, true);
  assert.deepEqual(removed, [M1, M2]);
});

test("a left click never removes an image", () => {
  // Left click is how you place the cursor and start a text selection. A
  // preview that deleted on left click was too easy to trigger by accident
  // (reported after the first shipped version), so this is the important half
  // of the contract.
  const removed: string[] = [];
  const preview = createImagePreview([pending(M1)], plainTheme, {
    inline: false,
    title: "Image ready to send",
    onRemove: (image) => removed.push(image.marker),
  });
  assert.ok(preview);
  const lines = preview.render(60);
  const caption = lines.findIndex((line) => line.includes(M1));

  // Left press, left click, left release: all must pass through untouched so
  // the renderer's own cursor and selection handling still sees them.
  for (const type of ["press", "click", "release"] as const) {
    const component = preview as { handleMouse?: (event: TuiMouseEvent) => unknown };
    const result = component.handleMouse?.({
      type,
      button: "left",
      x: 1,
      y: caption,
      screenX: 1,
      screenY: caption,
      width: 60,
      height: lines.length,
      shift: false,
      alt: false,
      ctrl: false,
    });
    assert.equal(result, undefined, `left ${type} must not be consumed`);
  }
  assert.deepEqual(removed, []);
});

test("a right click on the title does not remove anything", () => {
  const removed: string[] = [];
  const preview = createImagePreview([pending(M1)], plainTheme, {
    inline: false,
    title: "Image ready to send",
    onRemove: (image) => removed.push(image.marker),
  });
  assert.ok(preview);
  const lines = preview.render(60);
  assert.equal(clickAt(preview, 0, lines.length), undefined);
  assert.deepEqual(removed, []);
});

test("without a removal handler the preview handles no mouse at all", () => {
  // The regular renderer has no mouse reporting, so the widget must not claim
  // a gesture the terminal cannot deliver.
  const preview = createImagePreview([pending(M1)], plainTheme, { inline: false, title: "Image ready to send" });
  assert.ok(preview);
  const lines = preview.render(60);
  assert.equal(clickAt(preview, 1, lines.length), undefined);
});

test("the preview renders no removal glyph any more", () => {
  const preview = createImagePreview([pending(M1)], plainTheme, {
    inline: false,
    title: "Image ready to send",
    onRemove: () => {},
  });
  assert.ok(preview);
  const rendered = preview.render(60).join("\n");
  assert.doesNotMatch(rendered, /✕/);
  assert.match(rendered, /\[Image #1\]/);
});

test("removing one of two images leaves the other's marker in the draft", () => {
  // The trailing space belongs to the marker (a paste inserts `marker + " "`),
  // so it leaves with it.
  const draft = `${M1} and ${M2} are here`;
  assert.equal(removeMarkerFromText(draft, M1), `and ${M2} are here`);
  assert.equal(removeMarkerFromText(draft, M2), `${M1} and are here`);
});

test("the right-button press is claimed, so the renderer produces a click", () => {
  // The regression this guards: only handling `click` left the press
  // unhandled. pi-tui then runs its own right-click paste and never records a
  // press target, so no click is ever synthesized and removal does nothing.
  // Reproduced by reading the renderer's flow in tui-alt-screen.js
  // (handleMouseEvent: `mousePressTarget` is only set when a component
  // returned a result).
  const preview = createImagePreview([pending(M1)], plainTheme, {
    inline: false,
    title: "Image ready to send",
    onRemove: () => {},
  });
  assert.ok(preview);
  const lines = preview.render(60);
  const caption = lines.findIndex((line) => line.includes(M1));
  const event = (type: string) => ({
    type,
    button: "right",
    x: 1,
    y: caption,
    screenX: 1,
    screenY: 2,
    width: 60,
    height: lines.length,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal((preview.handleMouse?.(event("press") as TuiMouseEvent) as { handled?: boolean })?.handled, true);
  assert.equal((preview.handleMouse?.(event("click") as TuiMouseEvent) as { handled?: boolean })?.handled, true);

  // A left press must stay unhandled for the same reason, in reverse: the
  // renderer needs it to place the cursor and start a selection.
  const leftPress = { ...event("press"), button: "left" };
  assert.equal(preview.handleMouse?.(leftPress as TuiMouseEvent), undefined);
});
