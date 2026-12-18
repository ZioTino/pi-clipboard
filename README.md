# pi-clipboard

[![npm](https://img.shields.io/npm/v/pi-clipboard.svg)](https://www.npmjs.com/package/pi-clipboard)
[![downloads](https://img.shields.io/npm/dm/pi-clipboard.svg)](https://www.npmjs.com/package/pi-clipboard)
[![license](https://img.shields.io/npm/l/pi-clipboard.svg)](LICENSE)
[![pi package](https://img.shields.io/badge/pi-package-blue)](https://pi.dev/packages/pi-clipboard)

Native clipboard **image paste** for the [pi coding agent](https://github.com/earendil-works/pi): press the paste key, get a real image attachment with an inline preview — on WSL, Linux, macOS, and Windows.

## What this does

| Platform | Image source |
|---|---|
| **WSL** | resident Windows host → Windows clipboard (WinForms), plus **clipboard history** and a mirror so WSL copies reach Win+V |
| **Windows** | pi-tui native helper |
| **macOS** | pi-tui native helper, `osascript`/`pbpaste` fallback |
| **Linux / Wayland** | `wl-paste` → `xclip` → `xsel` → native |
| **Linux / X11** | `xclip` → `xsel` → `wl-paste` → native |

Paste, and you get a marker in the editor plus a live preview above it:

```
Image ready to send  — right click on the image to remove
[Image #1]  128×96 · Windows clipboard
[Image #1]
```

- **The marker is the attachment.** `[Image #1]` in the draft is what attaches the bytes on submit; delete it and the image is not sent, move it and the image attaches where you moved it. Numbers are never reused.
- **Right-click the image or its caption to drop it**, or delete the marker, or `/paste-remove <n>`. Left click is never a removal gesture — it places the cursor or starts a selection.
- **Several images tile** side by side in the preview and in the transcript, wrapping when the width runs out. `imageCells` (default 28) sets how wide they draw.
- **On submit** the marker becomes a real image block in the message, and a transcript entry keeps the picture visible under the message (pi renders a user message as text only).
- **The preview is framed** following pi-tidy's user-message style for shape and colour; `frameImages=false` removes the edge. In fullscreen the frame closes around the picture, in regular mode it leaves the picture's rows open.
- **Text-only models**: the image is attached and visible, but the provider drops it. The extension warns at paste time instead of letting the model answer "I can't see an image".

While the clipboard is read, a spinner reports the real phase and names a backend that hangs instead of spinning forever.

## Install

From npm (listed in the [Pi package gallery](https://pi.dev/packages/pi-clipboard)):

```bash
pi install npm:pi-clipboard
```

Or pinned to a release tag:

```bash
pi install git:github.com/ZioTino/pi-clipboard@v0.0.19
```

Or from a local checkout while changing the extension:

```bash
pi install ~/projects/pi-clipboard
```

Requirements:

- **WSL**: nothing. The extension compiles its own Windows host on first use (about 2 s once, then ~0.4–0.7 s per start) and falls back to PowerShell if the compiler is missing.
- **Linux**: `xclip` or `xsel` for X11, `wl-clipboard` for Wayland. Images need `xclip` or `wl-paste`; `xsel` is text-only.
- **macOS**: nothing.

Check what was detected with `/clipboard-doctor`:

```
pi-clipboard 0.0.18
Platform: Windows clipboard (WSL bridge)
Backend order: windows-bridge → wl-paste → xclip → xsel
Clipboard history: available
Inline images: yes
Paste key: alt+v (Windows Terminal takes ctrl+v for its own paste; also /paste)
Host: compiled
History mirror: on
```

## If the paste key does nothing — Windows Terminal and `ctrl+v`

**Windows Terminal consumes `ctrl+v` before pi sees it**; the terminal acts on the key itself and no byte reaches the app. That is a terminal setting, not an extension bug ([microsoft/terminal#16280](https://github.com/microsoft/terminal/issues/16280)). On WSL, pi binds both `alt+v` and `ctrl+v` to the paste action.

- **Simplest**: press **`alt+v`**, or run `/paste`. `/clipboard-doctor` prints the right key for the detected terminal.
- **To reclaim `ctrl+v`** in Windows Terminal, edit `settings.json` (`Ctrl+Shift+,`) and change both claims on it — your Paste action and the built-in default:

```jsonc
"keybindings": [
  { "id": "User.paste", "keys": "ctrl+shift+v" },  // your Paste action moves off ctrl+v
  { "id": null, "keys": "ctrl+v" }                 // unbind the built-in one so it reaches pi
]
```

`{ "id": null }` is the current form; on Windows Terminal older than **1.23** use `{ "id": "unbound", "keys": "ctrl+v" }` ([microsoft/terminal#18430](https://github.com/microsoft/terminal/issues/18430)).

## Commands

| Command | What it does |
|---|---|
| `/paste` | Paste from the clipboard (for terminals that swallow the paste key) |
| `/paste-remove` | List pasted images; `/paste-remove <n>` or `/paste-remove all` to drop them |
| `/paste-history` | Win+V picker: images and text from the Windows clipboard history |
| `/clipboard` | Show settings |
| `/clipboard <key>=<value>` | Change a setting (booleans, or `imageCells=<n>`) |
| `/clipboard-doctor` | Which version, backends, host, paste key and history mirror are active |

## Settings

Stored in `~/.pi/agent/pi-clipboard.json`:

| Key | Default | Meaning |
|---|---|---|
| `attachImages` | `true` | Attach the image. `false` writes a temp file and inserts the path (pi's own behaviour). |
| `attachImagePaths` | `true` | When the clipboard holds the path of an image file as text (some viewers copy the path), attach the image instead. Ignored when `attachImages` is `false`. |
| `preview` | `true` | Show the pending preview and the transcript entry. |
| `inlinePreview` | `true` | Draw the picture. `false` keeps the caption only. |
| `frameImages` | `true` | Put an edge around the pending preview and the transcript entry, following pi-tidy's user-message style and colour. The edge is sized to its content. |
| `imageCells` | `28` | How wide a pasted picture is drawn, in terminal cells (8–120). |
| `history` | `true` | Allow `/paste-history`. |
| `claimPasteKey` | `true` | Replace pi's paste action with this one. |
| `mirrorClipboard` | `true` | Re-publish WSL copies so Windows clipboard history (Win+V) records them. Takes effect immediately; requires the compiled host. |

## Fullscreen mode

pi's default `tuiMode` is `fullscreen` (the alternate screen). Images are drawn in both modes; only the edge differs: fullscreen closes it around the picture, regular mode leaves the picture's rows open. Switch with `/settings` → **TUI mode**; `/clipboard-doctor` prints the current mode.

## Tests

```bash
npm test        # 155 tests, no PowerShell or display needed
npx tsc --noEmit
```

Covered without spawning a clipboard tool: both daemon parsers, image sniffing, backend ordering, marker matching and queue semantics, compiled-host build/cache decisions, path translation, the paste-key hint, mouse vs keyboard removal, the preview/entry layout (including image rows and tiling), and the footer-vs-transcript status behaviour.

## License

MIT — see [LICENSE](LICENSE). The implementation notes and measurements live in [AGENTS.md](AGENTS.md).
