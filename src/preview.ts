/**
 * Rendering pasted images.
 *
 * Two separate surfaces, because they answer two different questions:
 *
 * - **Pending preview** (a widget above the editor): "what is about to be
 *   sent?" Shown while the marker is still in the draft, so the user can check
 *   they grabbed the right screenshot before submitting. A widget rather than a
 *   message because a message would enter the transcript and the LLM's context
 *   before the user committed to it.
 * - **Sent preview** (a custom entry in the transcript): "what did I send?" pi
 *   renders a user message as text and drops its images, so after submitting,
 *   the attachment is invisible. An entry with a renderer that draws the image
 *   is the only way to confirm delivery, and being an entry (not a message) it
 *   stays out of the LLM context.
 */

import { Container, Image, MouseRegion, Spacer, Text, getCapabilities } from "@earendil-works/pi-tui";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";

/**
 * The theme pi hands to renderers: `fg`/`bg`/`bold`/`dim` over a colour name.
 * Structural rather than imported because pi exports `Theme` from its
 * interactive bundle, and an extension that imports that bundle drags the whole
 * TUI into its module graph.
 */
export interface RendererTheme {
  fg(color: ThemeColorName, text: string): string;
  bg?(color: string, text: string): string;
  bold?(text: string): string;
}

import { markerNumber } from "./queue.ts";
import type { PendingImage } from "./types.ts";
import { Framed, resolveFrameLook } from "./frame.ts";
import { ImageGrid } from "./grid.ts";

/** Custom entry type for the transcript preview. Namespaced to avoid collisions. */
export const SENT_PREVIEW_ENTRY = "pi-clipboard/images";
/**
 * The foreground tokens this module uses, named as pi names them. Written out
 * rather than imported from pi's interactive theme module: importing
 * `ThemeColor` would pull that bundle (and its schema machinery) into the
 * extension's module graph for the sake of six string literals.
 */
export type ThemeColorName = "accent" | "dim" | "muted" | "text" | "border";

export interface SentPreviewData {
  images: Array<{ data: string; mimeType: string; width?: number; height?: number }>;
}

const SOURCE_LABELS: Record<string, string> = {
  "windows-bridge": "Windows clipboard",
  "windows-history": "Windows clipboard history",
  "windows-powershell": "Windows clipboard",
  "wl-paste": "Wayland clipboard",
  xclip: "X11 clipboard",
  xsel: "X11 clipboard",
  pbpaste: "macOS pasteboard",
  osascript: "macOS pasteboard",
  native: "system clipboard",
  "file-path": "image file",
};

/**
 * Whether this terminal can draw a picture at all.
 *
 * pi-tui reports the protocol it detected (`kitty`, `iterm2`, or `false`). When
 * the answer is `false` every image falls back to a text line, which is useful
 * once but is noise when repeated for every paste — so the fallback is offered
 * as a single compact line instead of a stack of them (see
 * {@link imageSummaryLines}).
 */
export function terminalSupportsImages(): boolean {
  try {
    return Boolean(getCapabilities().images);
  } catch {
    return false;
  }
}

/**
 * A text description used when inline images are off or unsupported.
 *
 * Kept to one line: `Image 7 · 1920×1080 · Windows clipboard`. On a supported
 * terminal this is the caption above the picture, so the wording is the same in
 * both cases and a screenshot/screen-reader user gets a consistent answer.
 *
 * The number comes from the image's own marker, never from its position in the
 * list. Positioning and numbering diverge the moment a session has more than
 * one paste turn: in the second turn the array holds two images but the markers
 * read `[Image #3]` and `[Image #4]`, so a positional caption labelled them
 * "image 1" and "image 2" directly above markers saying `#3` and `#4` (reported
 * as the first issue against 0.0.1). The marker is the identifier the text and
 * the transcript use, so it is the one the preview must show.
 */
export function imageSummaryLines(images: readonly PendingImage[], prefix = "Pasted"): string[] {
  return images.map((image) => {
    const number = markerNumber(image.marker);
    // Fall back to the marker text itself rather than a position: a marker this
    // build cannot parse is still more useful than a number that is wrong.
    const label = number !== undefined ? String(number) : image.marker;
    const dimensions = image.width && image.height ? ` · ${image.width}×${image.height}` : "";
    const source = SOURCE_LABELS[image.source] ?? image.source;
    return `${prefix} image ${label}${dimensions} · ${source}`;
  });
}

export interface PreviewOptions {
  /** Draw the picture. False renders the summary line only. */
  inline: boolean;
  /**
   * Put an edge around the whole preview (title, captions and picture).
   *
   * On by default; the shape and colour follow pi-tidy when it is configured
   * (see `frame.ts`), and fall back to a rail in the theme's `border` colour.
   * `false` is the plain, chrome-free widget that shipped before 0.0.6.
   */
  frame?: boolean;
  /**
   * Draw the side bars on the picture's own rows too. Only when the renderer
   * paints images after text (pi's fullscreen); regular mode must not, or the
   * bars overwrite the picture (see `frame.ts`).
   */
  closed?: boolean;
  maxWidthCells?: number;
  title?: string;
  /**
   * How to remove an image. Shown as a footer hint so the affordance is
   * discoverable — the markers are editable text, but nothing about a picture
   * above the editor says so on its own.
   */
  removeHint?: string;
  /**
   * Called when the user right-clicks an image.
   *
   * Right click, not left: the widget sits directly above the editor and a
   * left click is how you place the cursor, select text, or hit "paste" in the
   * renderer's own right-click menu. Removing on a left click made an
   * accidental deletion far too easy (reported after the first version shipped
   * with a `✕`). A right click on a picture is not an existing gesture here, so
   * it is free to mean "remove".
   *
   * Mouse input only reaches a component in fullscreen mode: pi's regular
   * renderer does not enable mouse reporting at all, so a widget there never
   * sees a click. The hint therefore still names the keyboard route, and this
   * callback is an additional affordance rather than the only way to remove an
   * image.
   */
  onRemove?: (image: PendingImage) => void;
}

/**
 * Build the component for a set of images.
 *
 * Returns `undefined` when there is nothing to show, which the widget and entry
 * renderers both treat as "render nothing" rather than "render an empty box".
 */
export function createImagePreview(
  images: readonly PendingImage[],
  theme: RendererTheme,
  options: PreviewOptions,
): Component | undefined {
  if (images.length === 0) return undefined;
  const container = new Container();
  const title = options.title;
  if (title) {
    // The removal hint rides on the title line rather than taking one of its
    // own: this widget sits directly above the editor, and every extra row
    // pushes the thing the user is typing into further down.
    const hint = options.removeHint ? `  ${theme.fg("dim", `— ${options.removeHint}`)}` : "";
    container.addChild(new Text(`${theme.fg("muted", title)}${hint}`, 0, 0));
  }

  const showPictures = options.inline && terminalSupportsImages();

  // Several pending images: tiles side by side, wrapping when the width runs
  // out. One image keeps the fuller single-image caption.
  if (images.length > 1) {
    container.addChild(new Spacer(1));
    container.addChild(
      new ImageGrid(
        images.map((image) => createImageTile(image, theme, options, showPictures)),
        2,
      ),
    );
    return withEdge(container, theme, options.frame, options.closed);
  }

  const summaries = imageSummaryLines(images, "");

  for (let position = 0; position < images.length; position += 1) {
    const image = images[position];
    if (!image) continue;
    container.addChild(new Spacer(1));
    // The caption is always printed, even with a picture: it carries the
    // dimensions, the source, and the marker to delete, which the picture
    // cannot say and which is how a user notices they pasted the wrong
    // screenshot or which image to remove.
    const summary = summaries[position]?.trim() ?? "";
    const marker = theme.fg("dim", image.marker);
    const caption = summary ? `${marker} ${theme.fg("dim", summary)}` : marker;
    // Right-clicking the caption works too, so the whole row is a target and
    // the user does not have to hit the picture itself.
    container.addChild(
      options.onRemove
        ? rightClickToRemove(new Text(caption, 0, 0), () => options.onRemove?.(image))
        : new Text(caption, 0, 0),
    );
    if (showPictures) {
      const picture = new Image(
        image.base64,
        image.mimeType,
        { fallbackColor: (text: string) => theme.fg("dim", text) },
        {
          maxWidthCells: options.maxWidthCells ?? 48,
          filename: image.marker,
        },
      );
      container.addChild(options.onRemove ? rightClickToRemove(picture, () => options.onRemove?.(image)) : picture);
    }
  }
  return withEdge(container, theme, options.frame, options.closed);
}

/**
 * One picture and its compact caption, for the side-by-side grid.
 *
 * The caption is just the marker and the dimensions: the source label and the
 * "image N" wording would make every tile as wide as the longest caption and
 * defeat the grid. The marker is kept because deleting it from the draft is how
 * an image is dropped, and right-clicking the tile removes it too.
 */
function createImageTile(
  image: PendingImage,
  theme: RendererTheme,
  options: PreviewOptions,
  showPictures: boolean,
): Component {
  const dimensions = image.width && image.height ? `${image.width}×${image.height}` : "";
  const caption = `${theme.fg("dim", image.marker)}${dimensions ? theme.fg("dim", ` · ${dimensions}`) : ""}`;
  const tile = new Container();
  tile.addChild(new Text(caption, 0, 0));
  if (showPictures) {
    tile.addChild(
      new Image(
        image.base64,
        image.mimeType,
        { fallbackColor: (text: string) => theme.fg("dim", text) },
        { maxWidthCells: options.maxWidthCells ?? 48, filename: image.marker },
      ),
    );
  }
  return options.onRemove ? rightClickToRemove(tile, () => options.onRemove?.(image)) : tile;
}

/**
 * Wrap a rendered preview in the configured edge, or leave it bare.
 *
 * Resolved per component build rather than per frame: pi re-renders the widget
 * often, and reading `settings.json` on every frame would be a file read per
 * keystroke. A config change therefore lands on the next paste or removal,
 * which is when the widget is rebuilt anyway.
 */
function withEdge(
  component: Component,
  theme: RendererTheme,
  enabled: boolean | undefined,
  closed = false,
): Component {
  if (enabled === false) return component;
  const look = resolveFrameLook(theme, undefined, closed);
  return look ? new Framed(component, look) : component;
}

/**
 * Wrap a component so a right click anywhere in it runs {@link onRemove}.
 *
 * **The press has to be claimed, not just the click.** pi-tui only synthesizes
 * a `click` for a press it has already dispatched to a component: a right-button
 * press that nothing handled falls through to `handleRightClickPaste` (the
 * renderer's own "paste text on right click" for Windows) and no click is ever
 * produced. Returning `handled` for the press is what puts this component into
 * the renderer's `mousePressTarget`, so the matching release produces the click
 * that arrives below.
 *
 * Left-button events are never touched: they place the cursor in the editor and
 * start a text selection over the transcript, and swallowing them would make the
 * preview a dead zone. Presses, drags and wheel events for other buttons keep
 * their normal behaviour too, so the wheel still scrolls the transcript.
 */
function rightClickToRemove(component: Component, onRemove: () => void): Component {
  return new MouseRegion(component, (event: TuiMouseEvent): TuiMouseEventResult | undefined => {
    if (event.button !== "right") return undefined;
    if (event.type === "press") return { handled: true };
    if (event.type === "click") {
      onRemove();
      return { handled: true };
    }
    return undefined;
  });
}

/**
 * Render the durable transcript entry.
 *
 * The entry data is deliberately the raw base64 and MIME type: it is written to
 * the session file, so a resumed session re-renders the image without the
 * clipboard. Dimensions are stored too, because they are cheap and avoid a
 * decode on every render.
 */
export function renderSentPreview(
  data: SentPreviewData | undefined,
  theme: RendererTheme,
  options: { inline: boolean; frame?: boolean; closed?: boolean; maxWidthCells?: number },
): Component | undefined {
  if (!data || !Array.isArray(data.images) || data.images.length === 0) return undefined;

  // No heading and no leading spacer: the entry is appended directly under the
  // user's message (see `index.ts`), so the first row it draws sits on the line
  // after the message. "Attached 1 image" was a second title for something the
  // caption already says.
  const container = new Container();
  const showPictures = options.inline && terminalSupportsImages();
  const maxWidthCells = options.maxWidthCells ?? 28;

  if (data.images.length > 1) {
    // The same tiles as the pre-send preview: side by side, wrapping when the
    // width runs out, so a message with several pictures does not become a
    // tall stack in the transcript.
    container.addChild(
      new ImageGrid(
        data.images.map((image) => createSentTile(image, theme, showPictures, maxWidthCells)),
        2,
      ),
    );
    return withEdge(container, theme, options.frame, options.closed);
  }

  for (const image of data.images) {
    const dimensions = image.width && image.height ? ` · ${image.width}×${image.height}` : "";
    container.addChild(new Text(theme.fg("dim", `[image${dimensions}]`), 0, 0));
    if (showPictures) {
      container.addChild(
        new Image(
          image.data,
          image.mimeType,
          { fallbackColor: (text: string) => theme.fg("dim", text) },
          // The size comes from the `imageCells` setting; the transcript row
          // lives under the message, where a large picture pushes the reply away.
          { maxWidthCells },
        ),
      );
    }
  }
  return withEdge(container, theme, options.frame, options.closed);
}

/** One sent picture and its caption, for the side-by-side grid. */
function createSentTile(
  image: SentPreviewData["images"][number],
  theme: RendererTheme,
  showPictures: boolean,
  maxWidthCells: number,
): Component {
  const dimensions = image.width && image.height ? ` · ${image.width}×${image.height}` : "";
  const tile = new Container();
  tile.addChild(new Text(theme.fg("dim", `[image${dimensions}]`), 0, 0));
  if (showPictures) {
    tile.addChild(
      new Image(
        image.data,
        image.mimeType,
        { fallbackColor: (text: string) => theme.fg("dim", text) },
        { maxWidthCells },
      ),
    );
  }
  return tile;
}

/** Build the entry payload from queued images. */
export function toSentPreviewData(images: readonly PendingImage[]): SentPreviewData {
  return {
    images: images.map((image) => ({
      data: image.base64,
      mimeType: image.mimeType,
      width: image.width,
      height: image.height,
    })),
  };
}
