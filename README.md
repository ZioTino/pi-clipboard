# pi-clipboard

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
| **WSL** | resident PowerShell daemon → Windows clipboard (WinForms) | sees every screenshot, browser copy, snipping-tool capture; also reads **Windows clipboard history** |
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
Image ready to send  — delete the marker in the draft, or /paste-remove <n>
[Image #1]  128×96 · Windows clipboard
──────────────────────────────────────────
[Image #1] 
```

On submit, the marker is replaced by an actual image block in the message, and a transcript entry keeps the picture visible — pi renders a user message as text only, so otherwise there is no confirmation the model ever got it.

## Install

```bash
pi install git:github.com/ZioTino/pi-clipboard@v0.0.1
```

Or from a local checkout while hacking on it:

```bash
pi install ~/projects/pi-clipboard
```

Requirements:

- **WSL**: nothing. The extension starts its own PowerShell process.
- **Linux**: `xclip` or `xsel` for X11, `wl-clipboard` for Wayland. Images need `xclip` or `wl-paste`; `xsel` is text-only (it has no `--target`).
- **macOS**: nothing.

Check what was detected:

```
/clipboard-doctor
```

```
Platform: Windows clipboard (WSL bridge)
Backend order: windows-bridge → wl-paste → xclip → xsel
Clipboard history: available
Inline images: yes
```

## Commands

| Command | What it does |
|---|---|
| `/paste` | Paste from the clipboard (for terminals that swallow the paste key) |
| `/paste-remove` | List pasted images; `/paste-remove <n>` or `/paste-remove all` to drop them |
| `/paste-history` | Win+V picker: images and text from the Windows clipboard history |
| `/clipboard` | Show settings |
| `/clipboard <key>=<true\|false>` | Change a setting |
| `/clipboard-doctor` | Which backends exist on this machine |

## Settings

Stored in `~/.pi/agent/pi-clipboard.json`:

| Key | Default | Meaning |
|---|---|---|
| `attachImages` | `true` | Attach the image. `false` writes a temp file and inserts the path (pi's own behaviour). |
| `preview` | `true` | Show the pending preview and the transcript entry. |
| `inlinePreview` | `true` | Draw the picture. `false` keeps the caption only — useful when the graphics protocol fights the transcript. |
| `history` | `true` | Allow `/paste-history`. |
| `claimPasteKey` | `true` | Replace pi's paste action with this one. |

## How the image reaches the model

pi exposes no "attach an image to the draft" call, so the extension uses the two hooks that exist:

1. **paste** — read the clipboard, keep the bytes, insert `[Image #N]` into the editor;
2. **submit** — the `input` event matches the markers in the draft and returns `action: "transform"` with the images attached.

The marker is the contract. Delete it and the image is not sent — the preview updates as you type; move it and the image attaches where you put it.

Removing an image is a two-sided edit: deleting `[Image #N]` from the draft drops the bytes from the queue immediately (so the preview stops advertising an image that will not be sent), and `/paste-remove <n>` does both sides for you without touching the keyboard cursor. A marker you are *mid-way* through deleting is not treated as gone, so a stray backspace cannot silently cost you the attachment. Markers are numbered monotonically and never reused, so two different pictures can never share `[Image #1]` in a scrolled-back transcript.

### Text-only models

An image attached to a model whose `input` does not include `"image"` is dropped at the provider — the picture is in the session file, the model just never sees it. The extension warns at paste time rather than letting the model answer "I can't see an image". On a custom provider, add `"input": ["text", "image"]` to the model entry in `models.json`; pi defaults a hand-written entry to `["text"]`.

## The PowerShell daemon

One process per pi session, started in the background on `session_start`.

- **Why not one call per paste:** a bare `powershell.exe -NoProfile -Command 1` costs 0.7–1.6 s here, and a WinForms image read adds another ~0.3 s. After `READY`, a text read is ~2 ms and an image read 5–70 ms (GDI+ PNG encoding, not IPC).
- **Why a bootstrap instead of `-EncodedCommand <script>`:** the WSL interop layer rejects command lines past ~14.7k encoded characters with a bare `powershell.exe: Invalid argument` — no PowerShell error at all. The script is ~10 kB UTF-16, i.e. ~26k encoded. The daemon is launched with a ~200-character bootstrap that reads the script over the `\\wsl.localhost` share with .NET's file API (which bypasses the UNC script-execution-policy block that stops `-File`).
- **Why WinForms for the clipboard and WinRT for history:** `Clipboard.GetImage()` works. WinRT's `GetBitmapAsync()` returns a `System.__ComObject` that PowerShell 5.1 cannot marshal to `IRandomAccessStreamWithContentType` — every cast fails. So history entries are restored with `SetHistoryItemAsContent` (what Win+V does) and then read back through the WinForms path.

## Tests

```bash
npm test        # 75 tests, no PowerShell needed
npx tsc --noEmit
```

The daemon protocol, both parsers, image sniffing, DIB→BMP, WSL path translation, backend ordering, marker matching and queue semantics are all covered without spawning anything. The backend order is table-driven off `planBackends()`, which is why the WSL-first rule is a test rather than a comment.

## Layout

```
src/
  daemon.ts         resident PowerShell process: protocol, framing, lifecycle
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
  clipboard-daemon.ps1
```
