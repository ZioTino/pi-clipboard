/**
 * A row of pasted-image tiles that wraps when the width runs out.
 *
 * Each tile is a small component (its caption over its picture). Tiles are
 * packed greedily into rows, so four 28-cell pictures sit two-across on a
 * narrow terminal and four-across on a wide one, and a fifth wraps.
 *
 * ## Why this cannot be an `HStack`
 *
 * A Kitty/iTerm2 picture is an escape sequence with no visible width, and
 * `C=1` leaves the cursor where the picture was placed. Two pictures are put
 * side by side by *printing spaces* between their escapes: the spaces advance
 * the cursor to the next tile's column, and being background-free they do not
 * paint over the picture. `HStack` composites lines with `sliceByColumn`, which
 * would cut an escape sequence it measures as zero-width differently. This
 * class keeps image lines verbatim and only pads them with spaces.
 *
 * The blank rows under a tile's picture stay **empty** when every tile on that
 * row is in its placeholder phase. pi-tui counts a Kitty image's height by
 * walking forward while the rows under it are empty, so spaces there would make
 * the picture one row tall and the renderer would clear it.
 */

import { type Component, type TuiMouseEvent, type TuiMouseEventResult, visibleWidth } from "@earendil-works/pi-tui";

import { fit, imageCellWidth, isImageLine } from "./image-line.ts";

interface Placed {
  component: Component;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface MeasuredTile {
  component: Component;
  width: number;
}

export class ImageGrid implements Component {
  private readonly tiles: readonly Component[];
  private readonly gap: number;
  /** Tile boxes from the last render, for mouse dispatch. */
  private placed: Placed[] = [];

  constructor(tiles: readonly Component[], gap = 2) {
    this.tiles = tiles;
    this.gap = Math.max(0, gap);
  }

  invalidate(): void {
    for (const tile of this.tiles) tile.invalidate?.();
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    for (const tile of this.placed) {
      if (event.y < tile.y || event.y >= tile.y + tile.height) continue;
      if (event.x < tile.x || event.x >= tile.x + tile.width) continue;
      return tile.component.handleMouse?.({
        ...event,
        x: event.x - tile.x,
        y: event.y - tile.y,
        width: tile.width,
        height: tile.height,
      });
    }
    return undefined;
  }

  render(width: number): readonly string[] {
    const available = Math.max(1, width);
    // Measure each tile at the full width, then pack. A tile's natural width is
    // its widest text row or the cells its picture occupies.
    const measured: MeasuredTile[] = this.tiles.map((component) => {
      const lines = component.render(available);
      let natural = 1;
      for (const line of lines) {
        natural = Math.max(natural, isImageLine(line) ? imageCellWidth(line) : visibleWidth(line.replace(/ +$/, "")));
      }
      return { component, width: Math.min(available, natural) };
    });

    const rows: MeasuredTile[][] = [];
    let row: MeasuredTile[] = [];
    let used = 0;
    for (const tile of measured) {
      const next = row.length === 0 ? tile.width : used + this.gap + tile.width;
      if (row.length > 0 && next > available) {
        rows.push(row);
        row = [];
        used = 0;
      }
      used = row.length === 0 ? tile.width : used + this.gap + tile.width;
      row.push(tile);
    }
    if (row.length > 0) rows.push(row);

    const output: string[] = [];
    const placed: Placed[] = [];
    for (const rowTiles of rows) {
      // Re-render at the packed width so captions fit their tile.
      const rendered = rowTiles.map((tile) => ({
        tile,
        lines: tile.component.render(tile.width),
      }));
      const height = Math.max(...rendered.map((tile) => tile.lines.length));
      const rowY = output.length;

      const columns: Array<{ x: number; width: number; lines: readonly string[]; component: Component }> = [];
      let x = 0;
      for (const tile of rendered) {
        columns.push({ x, width: tile.tile.width, lines: tile.lines, component: tile.tile.component });
        x += tile.tile.width + this.gap;
      }

      for (let line = 0; line < height; line += 1) {
        const segments = columns.map((column) => column.lines[line] ?? "");
        // A row of image placeholders must stay empty: any visible cell there
        // ends pi-tui's image block and the picture is cleared.
        if (segments.every((segment) => segment.trim() === "")) {
          output.push("");
          continue;
        }
        let text = "";
        let cursor = 0;
        for (let index = 0; index < columns.length; index += 1) {
          const column = columns[index]!;
          const segment = segments[index] ?? "";
          if (column.x > cursor) {
            text += " ".repeat(column.x - cursor);
            cursor = column.x;
          }
          const body = isImageLine(segment)
            ? // Never clip a picture; pad after it with spaces, which advance
              // the cursor to the next tile without painting over the image.
              segment + " ".repeat(Math.max(0, column.width - visibleWidth(segment)))
            : fit(segment, column.width);
          text += body;
          cursor += visibleWidth(body);
        }
        output.push(text);
      }

      for (const column of columns) {
        placed.push({
          component: column.component,
          x: column.x,
          y: rowY,
          width: column.width,
          height: column.lines.length,
        });
      }
    }
    this.placed = placed;
    return output;
  }
}
