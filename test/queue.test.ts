import { test } from "node:test";
import assert from "node:assert/strict";

import { createPasteQueue, markerFor, markerNumber, markersIn } from "../src/queue.ts";
import { imageSummaryLines } from "../src/preview.ts";
import type { ClipboardImage } from "../src/types.ts";

/** A 1x1 PNG; small enough to inline and structurally valid (has an IHDR). */
const PNG_1x1 = Uint8Array.from(
  Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  ),
);

function image(overrides: Partial<ClipboardImage> = {}): ClipboardImage {
  return { bytes: PNG_1x1, mimeType: "image/png", source: "windows-bridge", ...overrides };
}

test("markers read back out of prose, in order", () => {
  assert.deepEqual(markersIn("before [Image #2] between [Image #1]"), [2, 1]);
  assert.deepEqual(markersIn("no markers here"), []);
  // A near miss must not match: it is not a token.
  assert.deepEqual(markersIn("[Image 1] [Image#1] [Image #]"), []);
});

test("adding an image produces a unique marker and a stable payload", () => {
  const queue = createPasteQueue();
  const first = queue.add(image());
  const second = queue.add(image());
  assert.equal(first.marker, markerFor(1));
  assert.equal(second.marker, markerFor(2));
  assert.notEqual(first.id, second.id);
  assert.equal(first.base64, Buffer.from(PNG_1x1).toString("base64"));
  assert.equal(first.width, 1);
  assert.equal(first.height, 1);
});

test("matching follows the draft, not the queue", () => {
  const queue = createPasteQueue();
  const one = queue.add(image());
  const two = queue.add(image());
  // The user moved the second marker in front of the first.
  const matched = queue.match(`${two.marker} then ${one.marker}`);
  assert.deepEqual(
    matched.map((entry) => entry.id),
    [two.id, one.id],
  );
});

test("a marker whose number was never issued matches nothing", () => {
  const queue = createPasteQueue();
  queue.add(image());
  assert.deepEqual(queue.match("[Image #9]"), []);
});

test("a duplicated marker attaches the image once", () => {
  const queue = createPasteQueue();
  const one = queue.add(image());
  const matched = queue.match(`${one.marker} ${one.marker} ${one.marker}`);
  assert.equal(matched.length, 1);
});

test("dropping the sent images leaves the rest queued", () => {
  const queue = createPasteQueue();
  const one = queue.add(image());
  const two = queue.add(image());
  queue.drop([one.id]);
  assert.equal(queue.size, 1);
  assert.deepEqual(
    queue.match(`${one.marker} ${two.marker}`).map((entry) => entry.id),
    [two.id],
  );
});

test("dropping everything keeps the numbering monotonic", () => {
  const queue = createPasteQueue();
  queue.add(image());
  queue.add(image());
  queue.drop();
  assert.equal(queue.size, 0);
  // Numbers are never reused: two different `[Image #1]` markers in two
  // different user messages would make a scrolled-back transcript lie about
  // which picture is which.
  assert.equal(queue.add(image()).marker, markerFor(3));
});

test("a dropped index is not reused", () => {
  const queue = createPasteQueue();
  const one = queue.add(image());
  const two = queue.add(image());
  queue.drop([one.id]);
  // The next paste takes #3, not the freed #1.
  assert.equal(queue.add(image()).marker, markerFor(3));
  assert.equal(queue.size, 2);
  // The dropped marker no longer resolves; the surviving one still does.
  assert.deepEqual(queue.match(one.marker), []);
  assert.ok(queue.match(two.marker).some((entry) => entry.id === two.id));
});

test("all() is ordered by marker number, not insertion order", () => {
  const queue = createPasteQueue();
  const one = queue.add(image());
  queue.add(image());
  queue.drop([one.id]);
  queue.add(image()); // index 3
  const markers = queue.all().map((entry) => entry.marker);
  assert.deepEqual(markers, [markerFor(2), markerFor(3)]);
});

test("an image without a readable PNG header still queues", () => {
  const queue = createPasteQueue();
  const pending = queue.add(image({ bytes: Uint8Array.from([1, 2, 3, 4]), mimeType: "image/jpeg" }));
  assert.equal(pending.width, undefined);
  assert.equal(pending.height, undefined);
  assert.equal(pending.mimeType, "image/jpeg");
});

test("marker numbers survive a round trip", () => {
  assert.equal(markerNumber(markerFor(1)), 1);
  assert.equal(markerNumber("[Image #7]"), 7);
  assert.equal(markerNumber("[Image #12]"), 12);
  assert.equal(markerNumber("no marker"), undefined);
  assert.equal(markerNumber("[Image #]"), undefined);
  assert.equal(markerNumber("[Image #1] trailing"), undefined, "must be the whole marker");
});

test("captions label images with their marker number, not their position", () => {
  // Reported as the first issue against 0.0.1: in the second paste turn the
  // draft read "[Image #3] [Image #4]" but the preview captioned them
  // "image 1" and "image 2", because the caption used the array position.
  const queue = createPasteQueue();
  queue.add(image());
  queue.add(image());
  queue.drop(); // end of turn 1
  const turn2a = queue.add(image());
  const turn2b = queue.add(image());

  const captions = imageSummaryLines([turn2a, turn2b]);
  assert.match(captions[0] ?? "", /image 3 /, `expected #3, got: ${captions[0]}`);
  assert.match(captions[1] ?? "", /image 4 /, `expected #4, got: ${captions[1]}`);
  // And the marker printed next to each caption must agree with it.
  assert.equal(markerNumber(turn2a.marker), 3);
  assert.equal(markerNumber(turn2b.marker), 4);
});

test("a single image after other turns is labelled with its own number", () => {
  const queue = createPasteQueue();
  for (let i = 0; i < 5; i += 1) queue.add(image());
  queue.drop();
  const solo = queue.add(image());
  assert.equal(markerNumber(solo.marker), 6);
  assert.match(imageSummaryLines([solo])[0] ?? "", /image 6 /);
});
