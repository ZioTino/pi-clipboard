# Changelog

Pi reads this file after a package update and shows entries newer than the last
version it saw (see `pi.changelogPath`). Headings follow Pi's format.

## [0.0.19] - 2026-12-18

- Privacy cleanup: test fixtures use generic paths and a neutral distro name
  instead of the author's (`/home/user`, `Ubuntu`), and AGENTS.md no longer spells
  out the commit email. Published tarballs before this one contained it.

## [0.0.18] - 2026-12-18

- README cleanup: removed the long WSL/pi-tui investigation, the viewer-copy
  table, the edge-drawing section, the Win+V history explanation, the daemon
  internals, the source layout, and stale test counts. The findings live in
  AGENTS.md; the README is for installing and using the extension.

## [0.0.17] - 2026-12-18

- Packaging only: npm metadata for the Pi package gallery, a changelog Pi can
  show after updates, CI, and npm trusted publishing. No behaviour change.

## [0.0.16] - 2026-12-18

- `/clipboard-doctor` prints `pi-clipboard <version>` — the code that is
  actually loaded, so "did my `/reload` take effect?" stops being guesswork.

## [0.0.15] - 2026-12-18

- Multiple **sent** images are tiled side by side (same grid and wrapping as the
  pre-send preview) instead of stacked one per row.

## [0.0.14] - 2026-12-18

- Multiple pending images are laid out side by side, wrapping when the width
  runs out. Each tile is its `[Image #n] · W×H` caption over its picture;
  right-clicking a tile removes that image.

## [0.0.13] - 2026-12-18

- The preview/entry edge is sized to its content instead of spanning the whole
  terminal.
- `imageCells` setting (default 28, 8–120) controls how wide pasted pictures
  are drawn; `/clipboard imageCells=24` changes it.

## [0.0.12] - 2026-12-18

- Sent images are drawn again in fullscreen (they were captioned from 0.0.8 to
  0.0.11 because of a measurement taken on 0.0.6), and are smaller.
- `/clipboard-doctor` reports the TUI mode.

## [0.0.11] - 2026-12-18

- The transcript attachment is appended **under** the user's message on the
  first provider request, has no duplicate `Attached N images` heading, and in
  fullscreen is an unframed line — one visual turn.

## [0.0.10] - 2026-12-18

- In fullscreen the pending preview's frame closes around the picture; regular
  mode keeps the open sides its renderer needs.

## [0.0.9] - 2026-12-18

- The edge follows pi-tidy's **user surface** style
  (`tidy.userMessageStyle`, falling back to `style`), so a setup can frame your
  messages and images while tool boxes stay rails.

## [0.0.8] - 2026-12-18

- Caption-only fallback for sent images in fullscreen (reverted in 0.0.12 —
  the blank entry it was based on came from 0.0.6's padded image rows).

## [0.0.7] - 2026-12-18

- Image rows pass through the frame untouched: padding them made pi-tui count
  the picture as one row tall, and the next redraw cleared it.

## [0.0.6] - 2026-12-18

- Preview and transcript image get an edge that follows pi-tidy's style and
  colour; `frameImages=false` turns it off.

## [0.0.5] - 2026-12-18

- `attachImagePaths`: when the clipboard holds the **path** of an image file as
  text (COSMIC's viewer `Ctrl+Shift+C`), attach the image instead of pasting the
  path.

## [0.0.4] - 2026-12-17

- Native Wayland: read the MIME type the selection actually advertised
  (`text/plain;charset=utf-8` only used to read as empty), report a `wl-paste`
  that cannot reach the compositor instead of treating it as empty, fall through
  to text for unattachable image types, and make `alt+v` a real fallback key.

## [0.0.3] - 2026-12-17

- Compiled Windows host (~4× faster start), clipboard-history mirror, right-click
  removal with a footer confirmation, Windows Terminal paste-key hint.

## [0.0.2] - 2026-12-17

- Preview captions show the marker number, not the array position.

## [0.0.1] - 2026-12-17

- First release: native clipboard image paste for pi with inline preview, WSL
  Windows-clipboard bridge, and Windows clipboard history.
