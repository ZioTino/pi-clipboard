import { test } from "node:test";
import assert from "node:assert/strict";

import { PasteProgress, formatElapsed, truncateMiddle } from "../src/progress.ts";

test("elapsed formatting is compact and never shows 0.0s for real work", () => {
  assert.equal(formatElapsed(0), "0.0s");
  assert.equal(formatElapsed(340), "0.3s");
  assert.equal(formatElapsed(4_240), "4.2s");
  assert.equal(formatElapsed(12_000), "12s");
  assert.equal(formatElapsed(65_000), "1m 05s");
});

test("the first message names the stage and includes the time", () => {
  const progress = new PasteProgress();
  const message = progress.message();
  assert.match(message, /Reading the clipboard/);
  assert.match(message, /\(\d+\.\ds\)/, "the user sees that time is passing");
});

test("a backend stage replaces the generic message", () => {
  const progress = new PasteProgress();
  progress.enter("windows");
  assert.match(progress.message(), /Windows clipboard/);
  progress.enter("wayland", "(wl-paste)");
  const message = progress.message();
  assert.match(message, /Wayland clipboard/);
  assert.match(message, /wl-paste/, "the hint says which tool is being waited on");
});

test("a slow read escalates to a diagnosis instead of spinning forever", () => {
  // The whole point of the escalation: a hung backend must not look like
  // progress. A zero threshold forces the slow branch deterministically (a
  // positive one would race the clock and make the test flaky).
  const progress = new PasteProgress(0);
  progress.enter("wayland", "(wl-paste)");
  const message = progress.message();
  assert.match(message, /still waiting/);
  assert.match(message, /interop|clipboard owner/, "names a plausible cause");
  assert.match(message, /wl-paste/, "still says where it is stuck");
});

test("a finished progress stops changing", () => {
  const progress = new PasteProgress();
  progress.finish();
  progress.enter("xclip");
  assert.equal(progress.isFinished, true);
  // A late `enter` must not resurrect the widget's text.
  assert.match(progress.message(), /Reading the clipboard/);
});

test("done and failed are terminal messages without elapsed noise", () => {
  const done = new PasteProgress();
  done.enter("done");
  assert.equal(done.message(), "Pasted");

  const failed = new PasteProgress();
  failed.enter("failed");
  assert.equal(failed.message(), "Clipboard read failed");
});

test("a detail follows the stage it belongs to", () => {
  const progress = new PasteProgress();
  progress.enter("xclip", "(xclip)");
  progress.enter("xsel");
  // The previous stage's detail must not leak into the next stage.
  assert.doesNotMatch(progress.message(), /xclip/);
});

test("a narrow terminal keeps the clock visible", () => {
  // Measured failure: an 80-column terminal clipped the slow hint's line to
  // "Reading the Windows clipboard… (0.0", hiding whether time was passing.
  // The clock is the whole point of the line, so it must survive a trim.
  const long = "Reading the Windows clipboard… (12.4s — still waiting — a hung clipboard owner)";
  for (const width of [16, 20, 30, 48, 60]) {
    const out = truncateMiddle(long, width);
    assert.ok(out.length <= width, `width ${width}: got ${out.length} chars: ${out}`);
    assert.match(out, /12\.4s/, `width ${width}: clock survived: ${out}`);
  }
});

test("a message that fits is untouched", () => {
  assert.equal(truncateMiddle("Reading… (0.3s)", 40), "Reading… (0.3s)");
});
