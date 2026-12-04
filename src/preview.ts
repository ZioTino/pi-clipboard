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

import { Container, Image, Spacer, Text, getCapabilities } from "@earendil-works/pi-tui";
import type { Component } from "@earendil-works/pi-tui";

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
  maxWidthCells?: number;
  title?: string;
  /**
   * How to remove an image. Shown as a footer hint so the affordance is
   * discoverable — the markers are editable text, but nothing about a picture
   * above the editor says so on its own.
   */
  removeHint?: string;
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
    if (summary) {
      container.addChild(new Text(`${marker} ${theme.fg("dim", summary)}`, 0, 0));
    }
    if (showPictures) {
      container.addChild(
        new Image(
          image.base64,
          image.mimeType,
          { fallbackColor: (text: string) => theme.fg("dim", text) },
          {
            maxWidthCells: options.maxWidthCells ?? 48,
            filename: image.marker,
          },
        ),
      );
    }
  }
  return container;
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
  options: { inline: boolean },
): Component | undefined {
  if (!data || !Array.isArray(data.images) || data.images.length === 0) return undefined;

  const container = new Container();
  const showPictures = options.inline && terminalSupportsImages();
  container.addChild(
    new Text(
      theme.fg("muted", `Attached ${data.images.length === 1 ? "1 image" : `${data.images.length} images`}`),
      0,
      0,
    ),
  );

  for (const image of data.images) {
    const dimensions = image.width && image.height ? ` · ${image.width}×${image.height}` : "";
    container.addChild(new Spacer(1));
    if (showPictures) {
      container.addChild(
        new Image(
          image.data,
          image.mimeType,
          { fallbackColor: (text: string) => theme.fg("dim", text) },
          { maxWidthCells: 48 },
        ),
      );
    } else {
      container.addChild(new Text(theme.fg("dim", `[image${dimensions}]`), 0, 0));
    }
  }
  return container;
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
