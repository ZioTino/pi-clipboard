# pi-clipboard

[![npm](https://img.shields.io/npm/v/pi-clipboard.svg)](https://www.npmjs.com/package/pi-clipboard)
[![downloads](https://img.shields.io/npm/dm/pi-clipboard.svg)](https://www.npmjs.com/package/pi-clipboard)
[![license](https://img.shields.io/npm/l/pi-clipboard.svg)](LICENSE)
[![pi package](https://img.shields.io/badge/pi-package-blue)](https://pi.dev/packages/pi-clipboard)

Native clipboard **image paste** for the [pi coding agent](https://github.com/earendil-works/pi): press the paste key, get a real image attachment with an inline preview — on WSL, Linux, macOS, and Windows.

Built because every clipboard extension available at the time failed on WSL, and the failure is invisible: the clipboard really does hold a screenshot, the tools really do report nothing, and there is no error to search for.

## Why the alternatives do not work on WSL

**WSLg bridges the Windows clipboard into Linux for text only.** Set a bitmap with `System.Windows.Forms.Clipboard::SetImage`, then ask X11 what is on the clipboard:

```
$ xtargets
TIMESTAMP
TARGETS
UTF8_STRING
TEXT
```

No `image/png`, no image type at all. `wl-paste --list-types` agrees. So the standard recipe — `wl-paste` on Wayland, `xclip -t image/png` on X11, pi-tui's native X11 helper — reads an image clipboard correctly and concludes it is empty. On this machine the native helper even loads and then returns `null` for `getImage()` while `getText()` returns `""`.

That is why extensions like `@pi-archimedes/image-paste` appear to "not work" on WSL rather than fail loudly: their backend chain is correct for a Linux desktop and structurally blind to WSL's clipboard bridge. (It also cannot bind its paste key without a `~/.pi/agent/keybindings.json`, which it offers to create in an interactive prompt that never runs.)

pi's own built-in paste has the same limit: `readClipboardImage` in `utils/clipboard-image.js` has a PowerShell fallback guarded by `isWSL()`, which covers the image but none of the history, and pi then inserts a *temporary file path* rather than attaching the picture.

## What this does

| Platform | Image source | Notes |
|---|---|---|
| **WSL** | resident Windows host → Windows clipboard (WinForms) | sees every screenshot, browser copy, snipping-tool capture; reads **Windows clipboard history**, and mirrors WSL copies into it |
| **Windows** | pi-tui native helper | |
| **macOS** | pi-tui native helper, `osascript`/`pbpaste` fallback | |
| **Linux / Wayland** | `wl-paste` → `xclip` → `xsel` → native | |
| **Linux / X11** | `xclip` → `xsel` → `wl-paste` → native | |

While the read runs you get a spinner that reports the actual phase, not a canned animation:

```
⠹ Reading the Windows clipboard… (1.3s)
```

If a backend hangs, the line says so and names the cause instead of spinning forever:

```
⠼ Reading the Wayland clipboard… (wl-paste) (6.2s — still waiting — a hung clipboard owner,
   a cold Windows interop start, or a WSL session with interop disabled)
```

Then a marker in the editor, a live preview above it, and the real dimensions:

```
Image ready to send  — right click on the image to remove
[Image #1]  128×96 · Windows clipboard
──────────────────────────────────────────
[Image #1] 
```

**Right-click the image (or its caption) to drop it.** There is no `✕` button to aim for, and left click is deliberately not a removal gesture: the preview sits directly above the editor, where a left click is how you place the cursor or start a selection. Mouse input only reaches a widget in pi's fullscreen renderer; in regular mode the hint names the keyboard route (`delete the marker in the draft, or /paste-remove <n>`) instead.

Removal confirmation is a short footer message (`removed [Image #1]`) rather than a chat notification: it clears itself after a moment, and pasting another image replaces it immediately. It never enters the transcript.

On submit, the marker is replaced by an actual image block in the message, and a transcript entry keeps the picture visible — pi renders a user message as text only, so otherwise there is no confirmation the model ever got it.

## Install

From npm (appears in the [Pi package gallery](https://pi.dev/packages/pi-clipboard)):

```bash
pi install npm:pi-clipboard
```

Or pinned to a release tag:

```bash
pi install git:github.com/ZioTino/pi-clipboard@v0.0.16
```

Or from a local checkout while changing the extension:

```bash
pi install ~/projects/pi-clipboard
```

Requirements:

- **WSL**: nothing. The extension starts its own resident Windows host. On first use it compiles a small C# helper with the `csc.exe` that ships inside .NET Framework — about 2 s once, then ~0.4–0.7 s per start instead of PowerShell's 1.5–3.3 s. If the compiler is missing or refuses to run, it falls back to PowerShell automatically.
- **Linux**: `xclip` or `xsel` for X11, `wl-clipboard` for Wayland. Images need `xclip` or `wl-paste`; `xsel` is text-only (it has no `--target`).
- **macOS**: nothing.

Check what was detected:

```
/clipboard-doctor
```

On WSL with the compiled host (sample output):

```
Platform: Windows clipboard (WSL bridge)
Backend order: windows-bridge → wl-paste → xclip → xsel
Clipboard history: available
Inline images: yes
Preview clicks: no (needs fullscreen mode and a pasted image)
Paste key: alt+v (Windows Terminal takes ctrl+v for its own paste; also /paste)
wl-paste: missing
xclip: missing
xsel: found
xdotool: missing
Host: compiled
History entries: 25
History mirror: on
```

`Host:` is `compiled` when the fast helper answered, or `powershell (compiled host unavailable)` when the fallback is in use. `Preview clicks:` turns to `yes (right click removes)` once an image has been pasted in fullscreen mode, because the renderer mode is only known once a preview widget exists.

## If the paste key does nothing — Windows Terminal and `ctrl+v`

Some terminals consume the paste key before the application sees it. **Windows Terminal does this for `ctrl+v` by default**, and the default cannot be overridden by the application: the terminal acts on the key itself and no byte reaches the pty, so pi's `app.clipboard.pasteImage` never fires. This is a terminal setting, not an extension bug — pi's own paste has the same limitation, and the upstream tracking issue is [microsoft/terminal#16280](https://github.com/microsoft/terminal/issues/16280) ("regardless of any mode settings ctrl+v is always processed by terminal rather than passing it to the app").

A user profile can also bind it explicitly. A typical Windows Terminal `settings.json` contains:

```json
{ "id": "User.paste", "keys": "ctrl+v" }
```

Measured consequence: `ctrl+v` in Windows Terminal pastes text at the terminal level and the app gets nothing. On WSL, pi binds the paste action to **both `alt+v` and `ctrl+v`** (`keybindings.js` uses the Windows key set whenever `isWSL()` is true).

### Quick fix (recommended): use `alt+v`

Nothing to configure. In Windows Terminal on WSL, press **`alt+v`** to paste. `/paste` always works too, and `/clipboard-doctor` prints the key to try for the terminal it detects:

```
Paste key: alt+v (Windows Terminal takes ctrl+v for its own paste; also /paste)
```

Under a terminal that does not steal the key (WezTerm, etc.) the hint stays `ctrl+v (or alt+v; /paste works too)`.

### If you want `ctrl+v` back in Windows Terminal

Two things claim `ctrl+v` on that machine:

1. a **user binding** in Windows Terminal's `settings.json` — `{ "id": "User.paste", "keys": "ctrl+v" }` (the "Paste" action);
2. Windows Terminal's **built-in** default binding of `ctrl+v` to paste (`Terminal.PasteFromClipboard`), which is still there even if you edit your own binding.

To give the key to pi, do both. Open the settings JSON (`Ctrl+Shift+,` in Windows Terminal, or **Settings → Actions**) at `%LOCALAPPDATA%\Packages\Microsoft.WindowsTerminal_*\LocalState\settings.json` and edit the `keybindings` array.

Before (default):

```json
"keybindings": [
  { "id": "User.copy.644BA8F2", "keys": "ctrl+c" },
  { "id": "User.find", "keys": "ctrl+shift+f" },
  { "id": "User.paste", "keys": "ctrl+v" },
  { "id": "User.splitPane.A6751878", "keys": "alt+shift+d" }
]
```

After:

```jsonc
"keybindings": [
  { "id": "User.copy.644BA8F2", "keys": "ctrl+c" },
  { "id": "User.find", "keys": "ctrl+shift+f" },
  { "id": "User.paste", "keys": "ctrl+shift+v" },   // 1. your Paste action no longer uses ctrl+v
  { "id": "User.splitPane.A6751878", "keys": "alt+shift+d" },
  { "id": null, "keys": "ctrl+v" }                  // 2. unbind the built-in ctrl+v paste so it reaches pi
]
```

`{ "id": null, "keys": "ctrl+v" }` is the form current Windows Terminal documents for unbinding a default binding; on builds older than **1.23** use `{ "id": "unbound", "keys": "ctrl+v" }` instead ([microsoft/terminal#18430](https://github.com/microsoft/terminal/issues/18430)). Windows Terminal re-reads `settings.json` when it is saved; if the change does not take effect, restart the terminal.

After that, `ctrl+v` reaches pi again and pastes an image.

## What the viewer's "copy" actually copied

Some viewers copy the file's **path**, not its pixels. COSMIC's image viewer, measured on `cosmic-comp`:

| Action | Clipboard contents | Paste result |
|---|---|---|
| `Ctrl+C` | nothing at all (`wl-paste` → `Nothing is copied`) | nothing to paste |
| `Ctrl+Shift+C` | `text/plain` with `/home/…/shot.jpeg` | the image is attached (`attachImagePaths`) |
| right-click → Copy (image) | `image/jpeg` with the pixels | the image is attached |

With `attachImagePaths` on (the default), a clipboard that holds exactly one absolute path to an existing image file is attached like an image: the rule is one line, a regular file, and bytes whose signature is PNG/JPEG/GIF/WebP/BMP. Any other text — prose, a relative path, several lines — still pastes as text.

If a paste seems to do nothing at all, check what the other application actually put on the clipboard:

```bash
wl-paste --list-types
```

`Nothing is copied` means no application owns the selection: the copy action itself did not happen (a different shortcut, or the app's copy is disabled), and pi-clipboard cannot do anything about it.

## Edges around the preview

The pending preview and the transcript entry are drawn as a box when `frameImages` is on (the default):

```
──────────────────────────────────────────
 Image ready to send  — right click to remove

 [Image #1] image 1 · 1280×720 · Wayland
──────────────────────────────────────────
```

With `"tidy": { "style": "frame" }` in `~/.pi/agent/settings.json` the same box gets corners and side bars. To frame only your own messages and pasted images while tool boxes keep rails, set `"tidy": { "style": "rail", "userMessageStyle": "frame" }`:

```
╭────────────────────────────────────────╮
│ Image ready to send                    │
│                                        │
│ [Image #1] image 1 · 1280×720 · Wayland│
╰────────────────────────────────────────╯
```

The shape follows pi-tidy's **user surface** — `userMessageStyle`, falling back to the global `style` (`rail` or `frame`) — and the colour follows `messageBorderColors.user` (the image belongs to your message, so the `custom` warning colour would be wrong). Without pi-tidy — or with `"tidy": { "enabled": false }` — the fallback is a rail in the theme's `border` colour. `frameImages=false` removes the edge entirely.

The edge is sized to what it contains — the widest row plus the bars — so it hugs the caption and picture instead of spanning the terminal like a full-width message. The rows a picture occupies are passed through to the terminal untouched: pi-tui counts an image's height by scanning forward while the rows under it are empty, so padding them (which the edge does to every text row) made the picture vanish on the next redraw. In **regular** mode the side bars are therefore skipped on the picture's own rows (the image covers them anyway). In **fullscreen** the renderer paints images after the text, so the frame closes all the way around the picture (the pending preview and the sent entry alike).

Several pending images are laid out **side by side** in the preview, in a row that wraps when the width runs out (two cells between tiles). Each tile is its `[Image #n] · W×H` caption over its picture; right-clicking a tile removes that image. The **sent** transcript entry tiles its images the same way, so a message with several pictures stays one compact block.

The transcript entry is appended **under** the user's message (not above it) and has no heading of its own: the first row is the `[image · W×H]` caption, with the picture below it (28 cells wide by default) in both modes. It reads as part of the message rather than as a second block.

pi-tidy cannot draw these edges itself: it patches pi's own message and tool components and has no hook for a third-party widget or entry renderer. So pi-clipboard reads tidy's settings rather than asking tidy to style it; a config change lands on the next paste, when the preview is rebuilt.

## Fullscreen mode

pi's default `tuiMode` is `fullscreen` (the alternate screen). Images are drawn in both modes now; the difference is the edge: fullscreen frames the picture all the way around (its renderer paints text before images), while regular mode leaves the picture's own rows open (it draws in line order and needs those rows empty). `/settings` → **TUI mode** switches; `/clipboard-doctor` prints the mode.

## Commands

| Command | What it does |
|---|---|
| `/paste` | Paste from the clipboard (for terminals that swallow the paste key) |
| `/paste-remove` | List pasted images; `/paste-remove <n>` or `/paste-remove all` to drop them |
| `/paste-history` | Win+V picker: images and text from the Windows clipboard history |
| `/clipboard` | Show settings |
| `/clipboard <key>=<true\|false>` | Change a setting |
| `/clipboard-doctor` | Which backends, host, paste key and history mirror are active |

## Settings

Stored in `~/.pi/agent/pi-clipboard.json`:

| Key | Default | Meaning |
|---|---|---|
| `attachImages` | `true` | Attach the image. `false` writes a temp file and inserts the path (pi's own behaviour). |
| `attachImagePaths` | `true` | When the clipboard holds the **path** of an image file as text, attach the image instead of pasting the path. Ignored when `attachImages` is `false`. |
| `preview` | `true` | Show the pending preview and the transcript entry. |
| `inlinePreview` | `true` | Draw the picture. `false` keeps the caption only — useful when the graphics protocol fights the transcript. |
| `frameImages` | `true` | Put an edge around the pending preview and the transcript entry. The shape and colour follow pi-tidy (`style`, `messageBorderColors.user`), falling back to a rail in the theme's `border` colour. The edge is sized to its content, not the terminal. |
| `imageCells` | `28` | How wide a pasted picture is drawn, in terminal cells (8–120). Applies to the pending preview and the transcript entry. |
| `history` | `true` | Allow `/paste-history`. |
| `claimPasteKey` | `true` | Replace pi's paste action with this one. |
| `mirrorClipboard` | `true` | Re-publish copies made inside WSL so Windows clipboard history (Win+V) records them. Takes effect immediately (`/clipboard mirrorClipboard=false`), unlike the other keys which need `/reload`. Requires the compiled host; the PowerShell fallback cannot run the watcher. |

## Why WSL copies were missing from Win+V

WSLg relays a Linux copy to Windows, but it sets `CanIncludeInClipboardHistory` to `0` — Windows' own "keep this out of the history" flag. Measured after `xsel --clipboard --input`:

```
FORMATS=UnicodeText|CanIncludeInClipboardHistory|CanUploadToCloudClipboard
FMT CanIncludeInClipboardHistory = 00000000
```

A copy made by a Windows process has no such format and is recorded normally. So text copied in WSL — including everything pi copies — works on the clipboard but never appears in the history.

The resident host watches for clipboard changes with a format listener and, when the content came from the WSLg relay (`msrdc.exe`) *and* carries the exclusion flag, re-publishes the same bytes from a Windows process. One line in the history, no content change. Content from a Windows app is left alone, and so is anything a password manager flagged deliberately — overriding that would be a privacy bug, not a feature. `mirrorClipboard=false` turns the watcher off.

Measured A/B with the watcher off and on, three rounds each: `off → 0 entries, on → 1 entry`, every time. After re-publishing the formats on the Windows clipboard are plain `UnicodeText` (the flag format is gone), which is exactly what a Windows-side copy looks like. The watcher only retries a relay-owned change whose flag has not settled yet (up to a few attempts), because a mid-write relay can briefly expose the content before setting the flag.

## The Windows clipboard host

One resident process, started in the background on `session_start`. There are two implementations speaking the same line protocol:

- **`scripts/clipboard-daemon.cs`** — compiled on first use by `csc.exe` (part of .NET Framework 4, present on every Windows 10/11) and cached on the Windows system drive. **The default host.** First line after spawn: **0.33–0.53 s** on `C:`.
- **`scripts/clipboard-daemon.ps1`** — the PowerShell fallback if no compiler is available or the build fails. First line after spawn: **1.5–3.3 s** (measured: ~1 s of that is PowerShell's own interpreter startup before a single statement runs).

Measured through the real code path, four consecutive starts:

```
2269 ms (cold + compile) · 657 ms · 440 ms · 437 ms      all host=compiled
```

The cache key is a hash of the C# source, so editing the host or upgrading the extension rebuilds once; an unchanged source reuses the binary with no compiler invocation at all. The compiled host is cached under `%LOCALAPPDATA%\pi-clipboard\` on native Windows, or a Windows temp directory reachable from WSL (e.g. `/mnt/c/Windows/Temp/pi-clipboard/`) — never under `/tmp`, because a Linux filesystem path cannot be executed by Windows.

Why a daemon rather than one PowerShell call per paste:

- a bare `powershell.exe -NoProfile -Command 1` costs 0.7–1.6 s here, and a WinForms image read adds another ~0.3 s;
- after `READY`, a text read is ~2 ms and an image read 5–70 ms (GDI+ PNG encoding, not IPC);
- the protocol is one request per stdin line, one response line each: `PING`, `PASTE`, `IMAGE`, `TEXT`, `FILES`, `HISTORY`, `HISTORYPICK <n>`, `MIRROR ON|OFF`, `SHUTDOWN`. Payloads are UTF-8 base64 so a response can never contain a newline. Requests are serialised through a promise chain.

Why WinForms for the clipboard and WinRT for history: `Clipboard.GetImage()` works. WinRT's `GetBitmapAsync()` returns a `System.__ComObject` that PowerShell 5.1 cannot marshal to `IRandomAccessStreamWithContentType` — every cast fails. So history entries are restored with `SetHistoryItemAsContent` (what Win+V does) and then read back through the WinForms path.

Why the PowerShell host is launched by a tiny bootstrap instead of `-EncodedCommand <script>` or `-File`: the WSL interop layer rejects command lines past ~14.7k encoded characters with a bare `powershell.exe: Invalid argument` — no PowerShell error at all — and a script on a `\\wsl.localhost` share is blocked by the execution policy even with `-ExecutionPolicy Bypass`. The bootstrap reads the `.ps1` with .NET's file API and `Invoke-Expression`s it.

## How the image reaches the model

pi exposes no "attach an image to the draft" call, so the extension uses the two hooks that exist:

1. **paste** — read the clipboard, keep the bytes, insert `[Image #N]` into the editor;
2. **submit** — the `input` event matches the markers in the draft and returns `action: "transform"` with the images attached.

The marker is the contract. Delete it and the image is not sent — the preview updates as you type; move it and the image attaches where you put it.

Removing an image is a two-sided edit: deleting `[Image #N]` from the draft drops the bytes from the queue immediately (so the preview stops advertising an image that will not be sent), and right-clicking the preview or `/paste-remove <n>` does both sides for you without touching the keyboard cursor. A marker you are *mid-way* through deleting is not treated as gone, so a stray backspace cannot silently cost you the attachment. Markers are numbered monotonically and never reused, so two different pictures can never share `[Image #1]` in a scrolled-back transcript.

### Text-only models

An image attached to a model whose `input` does not include `"image"` is dropped at the provider — the picture is in the session file, the model just never sees it. The extension warns at paste time rather than letting the model answer "I can't see an image". On a custom provider, add `"input": ["text", "image"]` to the model entry in `models.json`; pi defaults a hand-written entry to `["text"]`.

## Tests

```bash
npm test        # 102 tests, no PowerShell or display needed
npx tsc --noEmit
```

The daemon protocol, both parsers, image sniffing, DIB→BMP, WSL path translation, backend ordering, marker matching and queue semantics, the compiled-host build/cache decisions, path translation, the paste-key hint, right-click vs left-click dispatch, and the footer-vs-transcript status behaviour are all covered without spawning anything. The backend order is table-driven off `planBackends()`, which is why the WSL-first rule is a test rather than a comment.

## Layout

```
src/
  daemon.ts         resident Windows host: protocol, framing, lifecycle, host choice
  host-build.ts     compile-and-cache the compiled host with csc.exe
  windows-bridge.ts parses daemon responses into clipboard payloads
  clipboard.ts      backend chain: WSL bridge, wl-paste, xclip, xsel, native
  environment.ts    backend ordering (the WSL-first rule lives here)
  exec.ts           bounded, detached command runner
  image-format.ts   signature sniffing, PNG geometry, DIB→BMP
  queue.ts          pending images, marker matching, marker removal
  progress.ts       the in-flight spinner and its phase messages
  preview.ts        pending widget + transcript entry rendering
  settings.ts       ~/.pi/agent/pi-clipboard.json
  index.ts          keys, submit hook, commands
scripts/
  clipboard-daemon.cs   compiled Windows host (default)
  clipboard-daemon.ps1  PowerShell fallback
```
