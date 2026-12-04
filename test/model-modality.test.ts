import { test } from "node:test";
import assert from "node:assert/strict";

import { modelAcceptsImages } from "../src/index.ts";

test("a model that lists image input accepts images", () => {
  assert.equal(modelAcceptsImages({ model: { input: ["text", "image"] } }), true);
});

test("a text-only model does not", () => {
  // This machine's actual model: `input` defaults to ["text"] for a
  // hand-written models.json entry (pi model-config.js:39), which is why the
  // user sees "I can't see the image" even though the attachment succeeded.
  assert.equal(modelAcceptsImages({ model: { input: ["text"] } }), false);
});

test("an unknown modality is treated as accepting", () => {
  // A false warning on every paste would be worse than the silent drop this
  // check explains, so "no information" errs toward attaching quietly.
  assert.equal(modelAcceptsImages({ model: undefined }), true);
  assert.equal(modelAcceptsImages(null), true);
  assert.equal(modelAcceptsImages({ model: {} }), true);
});
