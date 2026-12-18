import { test } from "node:test";
import assert from "node:assert/strict";

import { visibleWidth, type Component, type TuiMouseEvent } from "@earendil-works/pi-tui";

import { ImageGrid } from "../src/grid.ts";

/**
 * Several pending images are tiled side by side and wrap when the width runs
 * out. Two things are easy to get wrong and are covered here:
 *
 * - pictures are escape sequences with no visible width; tiles are separated by
 *   spaces so the cursor reaches the next tile's column without painting over
 *   the image;
 * - a row of image placeholders must stay empty, or pi-tui counts the picture as
 *   one row tall and clears it.
 */

function textTile(text: string, onClick?: (event: TuiMouseEvent) => void): Component {
  return {
    render: (width: number) => [text.padEnd(Math.min(width, text.length))],
    invalidate: () => {},
    handleMouse: onClick
      ? (event) => {
          onClick(event);
          return undefined;
        }
      : undefined,
  } as Component;
}

function imageTile(marker: string, cells: number): Component {
  const escape = `\x1b_Ga=T,f=100,C=1,c=${cells},r=2,i=7;QUJD\x1b\\`;
  return {
    render: () => [marker, escape, "", ""],
    invalidate: () => {},
  } as Component;
}

test("tiles sit side by side and wrap at the available width", () => {
  const grid = new ImageGrid([textTile("AAA"), textTile("BBB"), textTile("CCC")], 2);
  const lines = grid.render(24);

  // 3 + 2 + 3 + 2 + 3 = 13, so all three fit; narrow it to force a wrap.
  assert.equal(lines.length, 1);
  assert.equal(visibleWidth(lines[0] ?? ""), 13);

  const narrow = new ImageGrid([textTile("AAAAA"), textTile("BBBBB"), textTile("CCCCC")], 2).render(12);
  assert.equal(narrow.length, 2, "the third tile wrapped");
  assert.equal((narrow[0] ?? "").includes("CCCCC"), false);
  assert.equal((narrow[1] ?? "").startsWith("CCCCC"), true);
});

test("pictures are laid out on one line, separated by spaces that advance the cursor", () => {
  const grid = new ImageGrid([imageTile("[1]", 4), imageTile("[2]", 4)], 2);
  const lines = grid.render(40);

  const caption = lines[0] ?? "";
  assert.equal(caption.indexOf("[1]") < caption.indexOf("[2]"), true);

  const anchors = (lines[1] ?? "").split("\x1b_G").length - 1;
  assert.equal(anchors, 2, "both pictures anchor on the same row");
  // First picture at column 0, second after 4 cells plus the 2-cell gap.
  const row = lines[1] ?? "";
  assert.equal(row.indexOf("\x1b_G", row.indexOf("\x1b_G") + 1) > row.indexOf("\x1b_G"), true);
  assert.equal(visibleWidth(row), 10, "the row spans both tiles and the gap");
});

test("a row of image placeholders stays empty", () => {
  const grid = new ImageGrid([imageTile("[1]", 4), imageTile("[2]", 4)], 2);
  const lines = grid.render(40);

  // captions, anchor, then the two placeholder rows
  assert.equal(lines[2], "");
  assert.equal(lines[3], "");
});

test("mouse events are dispatched to the tile under the pointer", () => {
  let clicked: string | undefined;
  const first = textTile("AAAA", () => {
    clicked = "first";
  });
  const second = textTile("BBBB", (event) => {
    clicked = `second@${event.x}`;
  });
  const grid = new ImageGrid([first, second], 2);
  grid.render(40);

  grid.handleMouse?.({ type: "click", button: "right", x: 7, y: 0, width: 40, height: 1 } as TuiMouseEvent);
  assert.equal(clicked, "second@1", "the second tile starts at column 6");
});
