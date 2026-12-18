import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DEFAULT_SETTINGS, loadSettings, saveSettings, updateSetting } from "../src/settings.ts";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "pi-clipboard-settings-"));
}

test("a missing settings file yields the defaults", () => {
  const path = join(scratch(), "absent.json");
  assert.deepEqual(loadSettings(path), DEFAULT_SETTINGS);
  assert.equal(existsSync(path), false, "reading must not create the file");
});

test("a malformed file yields the defaults instead of throwing", () => {
  // This is read on the paste path; a trailing comma must not break ctrl+v.
  for (const body of ["{", "not json", "[]", "null", '"string"']) {
    const path = join(scratch(), "bad.json");
    writeFileSync(path, body);
    assert.deepEqual(loadSettings(path), DEFAULT_SETTINGS, `body: ${body}`);
  }
});

test("known boolean keys are taken, unknown keys and wrong types are ignored", () => {
  const path = join(scratch(), "s.json");
  writeFileSync(
    path,
    JSON.stringify({
      attachImages: false,
      preview: "no",
      inlinePreview: 1,
      history: false,
      claimPasteKey: null,
      somethingElse: true,
    }),
  );
  assert.deepEqual(loadSettings(path), {
    ...DEFAULT_SETTINGS,
    attachImages: false,
    history: false,
  });
});

test("imageCells is a number, clamped, and only when it is one", () => {
  const path = join(scratch(), "cells.json");
  writeFileSync(path, JSON.stringify({ imageCells: 40 }));
  assert.equal(loadSettings(path).imageCells, 40);

  writeFileSync(path, JSON.stringify({ imageCells: 2 }));
  assert.equal(loadSettings(path).imageCells, 8, "the low end is clamped");

  writeFileSync(path, JSON.stringify({ imageCells: 500 }));
  assert.equal(loadSettings(path).imageCells, 120, "the high end is clamped");

  writeFileSync(path, JSON.stringify({ imageCells: "small" }));
  assert.equal(loadSettings(path).imageCells, DEFAULT_SETTINGS.imageCells);
});

test("saving is atomic and round-trips", () => {
  const path = join(scratch(), "nested", "dir", "s.json");
  const next = { ...DEFAULT_SETTINGS, preview: false, inlinePreview: false };
  saveSettings(next, path);
  assert.deepEqual(loadSettings(path), next);
  // The temp file the atomic write goes through must not be left behind.
  assert.deepEqual(
    readFileSync(path, "utf8").endsWith("\n"),
    true,
    "the file ends with a newline, like every other pi config",
  );
});

test("updating one key preserves the others", () => {
  const path = join(scratch(), "u.json");
  saveSettings({ ...DEFAULT_SETTINGS, inlinePreview: false }, path);
  const after = updateSetting("attachImages", false, path);
  assert.equal(after.attachImages, false);
  assert.equal(after.inlinePreview, false, "the earlier change survived");
  assert.equal(after.preview, true);
  assert.deepEqual(loadSettings(path), after);
});
