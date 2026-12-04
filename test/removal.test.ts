import { test } from "node:test";
import assert from "node:assert/strict";

import { removeMarkerFromText } from "../src/queue.ts";
import { isMarkerBeingEdited } from "../src/index.ts";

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
