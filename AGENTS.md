# pi-clipboard

Clipboard **image paste** for the [pi coding agent](https://github.com/earendil-works/pi).
A keypress reads the system clipboard, attaches a real image to the message, and
shows it inline.

This file is the project's engineering record: the measured facts the code is
built on, the bugs that were found and why they happened, and the rules that keep
them from coming back. Read it before changing anything under `src/`.

Repository: <https://github.com/ZioTino/pi-clipboard> · install with
`pi install npm:pi-clipboard` or `git:github.com/ZioTino/pi-clipboard@v0.0.18`

## Shape

| | |
|---|---|
| Language | TypeScript, run through pi's jiti loader (no build step) |
| Runtime deps | none — pi and pi-tui are peer dependencies |
| Peer floor | `@earendil-works/pi-coding-agent` / `pi-tui` `>=1.6.0` (developed against 1.8.0) |
| Tests | `npm test` — 102 tests, `node --test` with type stripping |
| Size | `src/` ~4.0k lines, `test/` ~1.5k, `scripts/clipboard-daemon.cs` 829, `scripts/clipboard-daemon.ps1` 275 |

`src/` by responsibility:

```
daemon.ts         resident Windows host: protocol, framing, lifecycle, host choice
host-build.ts     compile-and-cache the compiled host with csc.exe
windows-bridge.ts parses daemon responses into clipboard payloads
clipboard.ts      backend chain; the read algorithm and its deadlines
environment.ts    backend ordering — the WSL-first rule lives here
exec.ts           bounded, detached command runner
image-format.ts   signature sniffing, PNG geometry
queue.ts          pending images, marker matching, marker removal
progress.ts       the in-flight spinner and its phase messages
preview.ts        pending widget + transcript entry rendering
settings.ts       ~/.pi/agent/pi-clipboard.json
index.ts          keys, submit hook, commands, session state
```

## Hard rules

1. **Measure, do not assume.** Every timing, size and platform claim in this file
   came from a command that was actually run. If you change one, re-run it and
   update the number here. Several "obvious" assumptions were wrong (see
   *Findings that corrected an assumption*).
2. **The clipboard read never blocks the UI.** Every external call has a deadline.
   The list is in *Timeouts*; a new call without one is a bug.
3. **`Unavailable` and `NoPayload` are different answers.** "The tool is not
   installed" is not "the clipboard is empty". Collapsing them makes ctrl+v a
   silent no-op on a machine with no clipboard tool at all.
4. **A broken primary backend must never be masked by an empty fallback.**
   On WSL the bridge is the source of truth; reporting "clipboard is empty"
   because xsel read a different, empty clipboard is a lie about a screenshot the
   user can see.
5. **The marker is the only identifier of an image.** Numbers come from
   `markerNumber()`, never from an array position. Positions and markers diverge
   the first time a session has two paste turns (that was issue #1).
6. **Session state is per-session, never module scope.** pi caches the module but
   re-invokes the factory per session, and a subagent runs its own session in the
   same process.
7. **Do not claim pi's `ctrl+v` with `registerShortcut`.** Replace
   `CustomEditor.onPasteImage` instead; a second registration earns a permanent
   shortcut-conflict warning and fights every other consumer of the key.
8. **Tests must not touch the real clipboard.** The Linux backends shell out to
   `xsel`/`xclip`, which read whatever another process copied. Inject `run`.
9. **No `require` in `src/`.** Node's test runner strips types only; anything
   that is not plain ESM syntax fails before pi even loads it.
10. **Relative imports carry the `.ts` extension.** jiti resolves them; Node's
    type stripping requires them. Both must work.

## Findings that corrected an assumption

These are the ones that cost time. Each was verified by running something.

### WSLg bridges text only — the reason this project exists

Set a bitmap with `System.Windows.Forms.Clipboard::SetImage`, then ask X11:

```
$ xtargets
TIMESTAMP
TARGETS
UTF8_STRING
TEXT
```

No `image/png`, no image type at all. `wl-paste --list-types` agrees. So
`wl-paste`, `xclip -t image/png`, and pi-tui's X11 native helper all read an
image clipboard correctly and conclude it is *empty*. Measured on WSLg 1.0.79.

pi-tui's helper makes this worse by looking healthy: it loads, `getText()`
returns `""`, and `getImage()` returns `null` on a clipboard that provably holds
a bitmap.

**Consequence:** on WSL the Windows clipboard is the source of truth and must be
tried first. `planBackends` encodes that; `test/environment.test.ts` asserts it.

### A Wayland selection is read by exact type, not by family

`wl-paste --type text/plain` fails with `Clipboard content is not available as
requested type` when the owner advertised only `text/plain;charset=utf-8`.
Measured on native Wayland (COSMIC / `cosmic-comp`, wl-clipboard 2.2): a data
source offering just that one type makes `wl-paste --list-types` print it, while
the bare type is refused. Toolkits differ here — GTK and wl-copy add the bare
`text/plain` (and `UTF8_STRING`, `TEXT`, `STRING`) themselves, so a chain tested
against them never sees the failure.

**Consequence:** the reader must request a type from the advertised list
(`pickTextType`), never assume the family's first member exists. The same rule
applies to `xclip -t`, but there the list always comes from `TARGETS`.

### `wl-paste` exits non-zero for both "empty" and "no display"

Empty selection: `Nothing is copied` on stderr, exit 1. A display that cannot be
reached: `Failed to connect to a Wayland server: ...`, exit 1. Treating every
non-zero exit as "empty" turned a broken `WAYLAND_DISPLAY` into a silent
"Clipboard has nothing to paste" and skipped the remaining backends.

**Consequence:** only the empty wording is an answer about the clipboard
(`WL_EMPTY_MESSAGE`); anything else is a backend failure and is reported.

### A viewer may copy the file *path*, not the image

Measured with COSMIC's image viewer on `cosmic-comp`: `Ctrl+C` publishes no
selection at all (`wl-paste --list-types` → `Nothing is copied`), `Ctrl+Shift+C`
publishes `text/plain;charset=utf-8` containing the absolute file path, and the
"Copy image" action publishes `image/jpeg` with the pixels. A user who presses
the wrong one gets either an empty clipboard (the same reading as a broken
backend) or a path pasted as text where they expected an attachment.

**Consequence:** the text branch offers a single absolute path of an existing
image file to the image attachment path (`imageFromPastedPath`), gated by
`attachImagePaths` and skipped when `attachImages` is false. This is a narrow
rule on purpose: one line, absolute after `~`/`file://`, a regular file, and an
image signature pi can take — anything else stays text.

### An application's "Copy" can publish nothing at all

Measured on Beeper 4.3.418 (Electron 45.6.1, running under XWayland — its
environment has `DISPLAY` and no `WAYLAND_DISPLAY`): the image viewer's "Copy"
left **no owner on either selection**. A 100 ms poll recorded
`wl-paste --list-types` → `Nothing is copied`, `xsel -b -o` → 0 bytes, and
`xclip -t TARGETS -o` → empty for the whole window, while the same poll caught a
normal `wl-copy`/`xclip` write within one interval. The bridges themselves work
on `cosmic-comp`: an X11 image set with `xclip` shows up as `image/png` through
`wl-paste`, and a `wl-copy` text lands in X11 `TARGETS`.

Beeper's bundle explains how that can happen: `writeImageToClipboard` first
fetches and decrypts the attachment (`readCopyableImage`), then
`navigator.clipboard.write`, and falls back to a main-process
`copyImageToClipboard`; the fallback chain's `catch` discards the reason. A
failure in the fetch/decrypt step therefore looks exactly like a working Copy.

**Consequence:** "paste did nothing" is not always a backend problem. Before
touching the reader, confirm a selection owner exists; COSMIC's viewer has the
same shape (`Ctrl+C` publishes nothing, `Ctrl+Shift+C` copies the path, the
right-click action copies the pixels).

### pi-tidy cannot style a third-party widget, so we follow its config

pi-tidy's frames are prototype patches on pi's own component classes:
`ToolExecutionComponent`, `UserMessageComponent`, `CustomMessageComponent`, the
compaction/branch boxes, the chat container's `addChild`, and bash rows. Its
public exports (`patchContainerBoxes`, `patchMessageBoxes`,
`patchToolBoxFrames`, `stripBackgroundFills`) all target those classes; there is
no `frameComponent(component)` and no registry a widget or an
`registerEntryRenderer` entry could join. Measured against pi-tidy 0.14.2: a
custom message drawn by another extension is framed (its renderer's rows go
inside), but a *widget* and an *entry renderer* are invisible to it.

**Consequence:** "style the preview from pi-tidy" cannot mean "let tidy draw it".
`frame.ts` reads pi-tidy's `userMessageStyle` (falling back to `style`) and
`messageBorderColors.user` from pi's `settings.json` and draws the same
rail/frame itself, falling back to a rail in
`border` when tidy is absent or disabled. `theme.fg` throws on unknown tokens
(hex included), so a hex colour from tidy's config is converted with pi-tui's
`parseColor`/`foregroundAnsi`, and any bad value falls back to `border`. The
`Framed` wrapper forwards mouse events with the content's own coordinates —
right-click removal lives inside it, and a wrapper that swallowed the event
would make the pictures unremovable.

### A frame must leave an image's rows empty

pi-tui works out how many rows a Kitty image covers by walking forward from the
image line while the following lines are empty (`getKittyImageReservedRows` in
`tui-main-screen.js`), and it deletes an image by id when a row inside that
block changes. Padding those rows to the width — which a frame does to every
text row — makes every placeholder row "visible", so the image counts as one
row tall; the next redraw clears it, and a transcript entry shows
`Attached 1 image` over twenty blank rows. Measured in WezTerm (kitty protocol)
with a 515×424 PNG: the pending widget looked fine, the transcript entry was
blank. iTerm2 is also affected differently: its whole image is one OSC sequence
whose base64 `visibleWidth` counts as text, so a frame that clips over-wide rows
drops the picture entirely.

**Consequence:** `Framed` passes image lines through byte-for-byte and leaves
the blank rows after them empty in **regular** mode; side bars are skipped on
those rows, because any visible cell there ends pi-tui's image block. Verified
structurally: the rendered entry's image line starts with `\x1b_G` and the
following rows have `visibleWidth` 0.

**Fullscreen is the exception.** Its renderer writes every text row first and
the image rows **last** (`drawKittyImagesLast`), so bars on the picture's rows
are painted before the image and cannot erase it. `Framed` therefore takes a
`closed` flag (set from `isFullscreenMode()`): the blank rows under the picture
carry both bars, and the anchor row gets the left bar plus the right bar drawn
at its absolute column (`\x1b[<width>G│\x1b[3G`) before the image escape,
because a suffix after the escape would be printed at the image's own top-left
cell (`C=1` leaves the cursor there). Verified in a fullscreen pty: the pending
preview's frame is closed on all rows, with the image escaping at column 3.

### Fullscreen re-places images; the 0.0.6 blank entry was our padding, not the mode

pi's default `tuiMode` is `fullscreen` (alternate screen). Its renderer transmits
a transcript image once, then deletes all placements (`ESC_Ga=d,d=a`) every
frame and re-places it with a placement-only command (`ESC_Ga=p,…`). Lowercase
`d=a` keeps the image data (kitty spec; WezTerm's `kitty_remove_all_placements`
only frees data for the uppercase variant), so placement reuse is sound.

0.0.8 shipped a caption-only fallback in fullscreen because a user's transcript
entry was blank there. That was a misdiagnosis: the blank entry was 0.0.6's
padded image rows, and the user's running session had not reloaded 0.0.7 when
they retested. 0.0.12 draws the picture in fullscreen again, and the closed
frame relies on the same renderer behaviour (`drawKittyImagesLast`): text rows
including the placeholder bars are written first, images last. Verified in a
captured fullscreen pty before release: one `c=36` transmission, the entry's
frame closed on every row, caption under the user message.

### Tiling pictures needs explicit cursor movement, not `HStack`

A kitty/iTerm2 picture is an escape with no visible width, and pi-tui's `Image`
uses `C=1` (the cursor stays where the picture was placed). `HStack` composites
rows with `sliceByColumn`, which would slice an escape it measures as
zero-width. `ImageGrid` (grid.ts) keeps each image line verbatim and separates
tiles with ordinary spaces: printing a space advances the cursor, and a
background-free space does not paint over the picture. The anchor row of each
tile therefore lands the next picture at its own column without any cursor
escape. Rows where every tile is in its placeholder phase are emitted as **empty
strings**, because pi-tui counts a picture's height by walking forward while the
rows under it are empty — a row of spaces would make it one row tall and the
renderer would clear it. Verified in a fullscreen pty with two pastes: both
captions on one row, both anchors on the next, eight empty placeholder rows.

**Consequence:** draw the picture in both modes; use `isFullscreenMode()` only to
choose the closed frame. `Framed` sizes the edge to its content: pi-tui's `Text`
pads every line to the width it rendered at, so measurement strips trailing
spaces (and `fit` trims before clipping, or a caption that fits exactly would get
an ellipsis from `truncateToWidth`). A picture contributes the cells in its
escape (`c=` for Kitty, `width=` for iTerm2), not `visibleWidth` (0). The entry is appended **after** the user message on
`before_provider_request` and has no heading. `turn_start` was measured to still
be too early (the caption landed above the message).

### `xsel` has no `--target`

`xsel --target image/png` prints its usage text and exits **0**. So `xsel` can
only read plain text — it is a text-only fallback, and worth keeping only because
an X11 box without `xclip` often has it. `xsel -b -o` also exits 0 with empty
output when the clipboard holds an image, which is indistinguishable from empty.

### `-EncodedCommand` is unreliable past roughly 14.7k encoded characters

The failure is `powershell.exe: Invalid argument` on **stderr**, with no
PowerShell error and exit code 1 — nothing that names the real cause.

Re-measured while writing this file: bisecting a *real* script gives
`5516 chars (14712 encoded) ok`, `5536 chars (14764 encoded) FAIL`, and the
boundary is **not monotonic** — 5540 ok, 5560 FAIL, 5700 ok, and a synthetic
ASCII script of 32700 encoded characters succeeds while the real 26620-character
daemon script fails every time. Content and cut point matter, not just length.

**Consequence:** do not put the daemon on the command line. It is launched by a
~556-character bootstrap that reads the script over the `\\wsl.localhost` share
with .NET's file API and `Invoke-Expression`s it. That is also why `-File` is not
used: a script on a UNC share is treated as downloaded content and blocked by the
default execution policy, and `-ExecutionPolicy Bypass` does not lift that for
UNC paths.

The comment in `daemon.ts` says "~14.7k" and "cannot go this way" — accurate
about the *consequence*, slightly overstated about the boundary. This file is the
precise record.

### PowerShell 5.1 cannot read WinRT bitmap streams

`DataPackageView.GetBitmapAsync()` → `RandomAccessStreamReference` works, but
`OpenReadAsync()` returns `System.__ComObject` and every cast fails:

```
Cannot convert the "System.__ComObject" value ... to type
"Windows.Storage.Streams.IInputStream"
AsStreamForRead: Cannot find an overload ... with the argument count: "1"
```

Compiling the same code with `Add-Type -TypeDefinition` against
`Windows.ApplicationModel.winmd` fails earlier (`Could not load file or assembly`,
HRESULT `0x80131047`). So the streaming route is closed from PowerShell 5.1.

**Workaround:** `Clipboard.SetHistoryItemAsContent($item)` (a supported call —
it is what Win+V does) followed by the ordinary WinForms `Clipboard.GetImage()`
read. Tested and working; also gives the user what they expect, since their
clipboard then holds the entry they picked.

### A one-shot PowerShell call is far too slow for a keypress

Measured on this machine:

| | time |
|---|---|
| `powershell.exe -NoProfile -Command 1` | 0.7–1.6 s |
| the same plus a WinForms image read | +0.3 s |
| daemon cold start (to `READY`) | 1.5–6 s (cold .NET + 9p file read) |
| daemon `PING` | ~2–13 ms |
| daemon image read | 5–70 ms (GDI+ PNG encode, not IPC) |

**Consequence:** one resident process per session, warmed in the background at
`session_start`, idle-reaped after 30 minutes, killed on `dispose`. The idle timer
is `unref`'d so a forgotten daemon can never hold pi's event loop open.

### PowerShell startup is the cost, not the clipboard work

Re-measured while adding the compiled host, same machine, first stdout line after spawn:

| host | |
|---|---|
| `powershell.exe`, script read over the 9p share | 1.5–3.3 s |
| `powershell.exe`, script on `C:` | 1.2–1.7 s |
| `powershell.exe -Command 1` (interpreter floor) | 0.7–1.0 s |
| compiled .NET Framework exe on `C:` | 0.33–0.53 s |
| compiled exe on the 9p share | 0.65–0.84 s |

Inside a start the clipboard work itself is ~40–400 ms (`Add-Type` 20–260 ms, `Clipboard.ContainsImage` 15–130 ms). So ~1 s of every PowerShell start is the interpreter, and no amount of script tuning removes it. The compiled host is built once by `scripts/clipboard-daemon.cs` and cached. Measured through the real `getClipboardDaemon()`, four consecutive starts:

```
2269 ms (cold + compile) · 657 ms · 440 ms · 437 ms      all host=compiled
```

First paste after READY: 9–12 ms. A `kill()` and restart reuses the cached binary; only a changed source hash (or a cleared cache) costs another compile.

**The variant that does not work:** piping the script to PowerShell over stdin to avoid the argv cap fails with `powershell.exe: Invalid argument` — the same interop limitation as `-EncodedCommand`, on the stdin path.

Compiling it was not free to discover:

- `Assembly.Load("System.Runtime.WindowsRuntime")` fails with `FileNotFoundException`; the identity that loads is `PublicKeyToken=b77a5c561934e089`, not the `b03f5f7f11d50a3a` every WinRT sample shows.
- `Type.GetType` on a WinRT type needs the contract assembly name: `Clipboard, Windows.ApplicationModel.DataTransfer, ContentType=WindowsRuntime`. Without it, HRESULT `0x80131047` ("assembly name or codebase was invalid") — which reads like a corrupt install.
- `DataPackageView.GetTextAsync` has two overloads, so a bare `GetMethod` throws `AmbiguousMatchException`. Pick the parameterless one.
- `Form.CreateControl()` on an unparented form does **not** create a handle, so `AddClipboardFormatListener` was never called and no `WM_CLIPBOARDUPDATE` ever arrived. Touching `.Handle` does.
- A PowerShell scriptblock `System.Threading.Timer` never fires: the callback needs a runspace the blocked `ReadLine` thread cannot give it (measured: zero ticks in 4 s). That is why the mirror exists only in the compiled host, and the PS script answers `MIRROR` with `UNAVAILABLE`.
- `spawn("C:\\Windows\\...")` from WSL fails with ENOENT even though Windows accepts the path. Node needs the `/mnt/c/...` form; only the *compiler's arguments* take `C:\...`.

### WSLg keeps copies out of Win+V — and says so in the data

`xsel --clipboard --input` puts the text on the Windows clipboard with
`CanIncludeInClipboardHistory = 00000000`, Windows' "do not record this" flag. Measured formats: `UnicodeText|CanIncludeInClipboardHistory|CanUploadToCloudClipboard`. A Windows-side `Set-Clipboard` or `clip.exe` copy has no flag format at all and is recorded.

The clipboard owner for a relay copy is `msrdc.exe` (WSLg's RDP client); for a Windows copy it is the copying app or none. So both signals are available: owner and flag.

Re-publishing the same content through `Clipboard.SetText`/`SetImage` from a Windows process records exactly one history entry and clears the flag. Verified A/B with the watcher on and off, three rounds each: `off → 0 entries, on → 1 entry`, every time. Only relay-owned content that carries the flag is touched: a password manager's deliberate `0` is left alone, which is the privacy-correct default.

### Windows Terminal eats `ctrl+v` before the app sees it

Windows Terminal binds `ctrl+v` to its own paste action by default
(`Terminal.PasteFromClipboard`), and a profile may also add
`{ "id": "User.paste", "keys": "ctrl+v" }` in
`%LOCALAPPDATA%\Packages\Microsoft.WindowsTerminal_*\LocalState\settings.json`.
The terminal acts on the key itself and no byte reaches the pty, so
`app.clipboard.pasteImage` never fires and paste does nothing — the extension is
not involved at all. It is a known non-overridable behaviour on the terminal
side (microsoft/terminal#16280: "regardless of any mode settings ctrl+v is
always processed by terminal rather than passing it to the app").

**Consequence:** on WSL the app-level binding already accepts both `alt+v` and
`ctrl+v` (`keybindings.js:63`, `windowsKeybindings` is true for WSL), so `alt+v`
is the paste key that works under a terminal which claims `ctrl+v`. `/clipboard-doctor`
reports which key to try. Do not try to fix this from the extension: it is a
terminal setting, and pi's own built-in paste has the same limitation.

To get `ctrl+v` back, unbind it in Windows Terminal: `{ "id": null, "keys":
"ctrl+v" }` on 1.23+, `{ "id": "unbound", "keys": "ctrl+v" }` on older builds
(microsoft/terminal#18430), and move your own `User.paste` binding off `ctrl+v`
too. Both are documented in README.md.

### WSL interop needs more than a binary in `PATH`

`WSL_INTEROP` names the socket `powershell.exe` actually needs; without it the
spawn fails even though `which` finds the binary. Processes started by a systemd
user service lose `WSL_*` entirely, so `/proc/version` (which contains
"microsoft" on every WSL kernel) is the fallback. `WSL_DISTRO_NAME` is what makes
the `\\wsl.localhost\<distro>\…` path nameable.

### A custom `models.json` entry defaults to text-only

pi's `ModelDefinitionSchema` (`dist/core/model-config.js`) declares
`input: Type.Array(..., { default: ["text"] })`. A multimodal model behind a
hand-written provider entry is therefore reported as text-only and images are
silently dropped at the provider. `"input": ["text", "image"]` is the fix; the
extension warns at paste time when `ctx.model.input` lacks `"image"`.

There is no `output` field — `{"output": ["text","image"]}` is an unknown key that
pi tolerates silently and that does nothing.

## pi API facts worth not rediscovering

Verified against pi 1.8.0.

- **No attach-to-draft API.** `ExtensionUIContext` exposes `pasteToEditor`,
  `setEditorText`, `getEditorText` — no cursor, no attachments. The only route is
  a marker in the text plus `action: "transform"` on the `input` event.
- **`ctrl+v` is `app.clipboard.pasteImage`**, handled inside `CustomEditor`
  *before* the editor sees the byte (`custom-editor.js:75`). Not in
  `RESERVED_KEYBINDINGS_FOR_EXTENSION_CONFLICTS`, so an extension shortcut would
  win — at the cost of a conflict warning. Replacing `onPasteImage` inherits pi's
  own dispatch instead.
- **A user message renders as text only**; its images are not drawn. Hence the
  `appendEntry` preview for confirmation after submit.
- **`session_start` fires again on `/reload` and on every `/new`/`/resume`, with
  no `session_shutdown`**, and pi keeps the installed `setEditorComponent`
  factory across them. Wrap-the-previous naively and the chain grows forever.
  `OWN_EDITOR_FACTORY` (`Symbol.for`) makes the wrapper self-unwrapping.
- **pi clears extension terminal-input listeners itself on reload**, so a cached
  "listener installed" flag lies and the fallback paste route stays dead. The flag
  is reset in `session_start`.
- **`ctx.ui.setWidget(key, factory)`** gives the factory pi's `TUI`, whose
  `requestRender()` is the only way to animate — without it a spinner only moves
  when something else repaints.
- **Theme tokens** are `accent`, `border`, `muted`, `dim`, `success`, `warning`,
  `error`, `text`. There is no `dim()` method; `dim` is a colour name.
- **`Theme` is exported from pi's interactive bundle**, not the root, so the
  codebase declares a structural `RendererTheme` instead of importing it.

## Timeouts

Every one of these exists because an unbounded call would freeze the paste key.

| Constant | Value | Why |
|---|---|---|
| `TOTAL_READ_BUDGET_MS` | 8 s | whole read; three hung backends cost one keypress |
| `PROBE_TIMEOUT_MS` | 1.2 s | `TARGETS` / `--list-types` listing |
| `TEXT_TIMEOUT_MS` | 3 s | one text or image transfer |
| `STARTUP_TIMEOUT_MS` | 30 s | daemon cold start only; nothing waits on it in the common case |
| `BUILD_TIMEOUT_MS` | 90 s | one-time `csc.exe` compile; a wedged compiler falls back to PowerShell |
| `REQUEST_TIMEOUT_MS` | 10 s | one daemon round trip |
| `IDLE_TIMEOUT_MS` | 30 min | reap an idle daemon |
| `MAX_IMAGE_BYTES` | 24 MB | reject before it reaches the model |
| `TICK_MS` (spinner) | 80 ms | repaint interval |
| slowdown threshold | 2.5 s | when progress escalates to a diagnosis |

## Bugs found, and the lesson in each

Kept because the same shape will recur.

1. **Preview captions used array position, not the marker number** (issue #1,
   fixed in 0.0.2). Second paste turn showed `[Image #3]` captioned "image 1".
   *Lesson:* one identifier per thing; derive, never renumber.
2. **Editor factory wrapped itself on every `session_start`.** Unbounded chain
   over the process lifetime. *Lesson:* "capture the previous factory" needs a
   way to recognise your own.
3. **Terminal-listener flag survived `/reload`.** Silent dead fallback.
   *Lesson:* reset per-session state on every start, not only on shutdown.
4. **`history` setting was stored, documented, displayed — and never read.**
   *Lesson:* a setting with no branch is a lie; grep for each key before release.
5. **"Tool not installed" reported as "clipboard is empty."** *Lesson:* the
   distinction between "no answer" and "answered nothing" is the whole error UX.
6. **A broken bridge was masked by an empty fallback.** *Lesson:* a primary
   source failing is not cancelled by a secondary source succeeding.
7. **Tests were not hermetic** — they passed or failed depending on what a
   browser had copied. Found by poisoning the clipboard and re-running.
   *Lesson:* inject the seam; ambient state is not a fixture.
8. **`node_modules` was committed** before `.gitignore` existed (16 402 files).
   *Lesson:* `.gitignore` before the first `git add`.
9. **Git object-format mismatch.** Local repo was SHA-1, the new remote SHA-256;
   `git push` refuses across formats with `the receiving end does not support
   this repository's hash algorithm`. *Lesson:* create the local repo with
   `git init --object-format=sha256` from the start, or re-init and recommit.
10. **Two configured copies of the extension** (local path + published tag)
    double-registered the paste key. *Lesson:* one entry per extension in
    `settings.json`.
11. **`notify(info)` writes to the transcript, permanently.** "Removed
    [Image #1]." used one info notification, which pi routes to `showStatus` —
    an appended child of the chat container. It stayed on screen for the rest
    of the session, once per removal. *Lesson:* `notify` is for news, not for
    feedback on an action; the footer (`setStatus`) replaces its own content.
12. **A test harness raced the feature it was testing.** Three "the watcher
    does not work" conclusions came from copying to the clipboard before the
    watcher had a window, or from reading the history before the 140 ms
    debounce plus Windows' own latency. The A/B that finally settled it sleeps
    past both. *Lesson:* when a timing claim is the result, the test has to
    wait for the system, not for the code.
14. **Right-click removal handled `click` but not `press`.** pi-tui only
    synthesizes a `click` for a press some component already handled; an
    unhandled right-button press falls through to `handleRightClickPaste` and
    no click is ever produced. The widget now returns `{handled: true}` on the
    press and performs the removal on the click. *Lesson:* the gesture is two
    events, and the first one has to be taken.
15. **Windows Terminal consumes `ctrl+v` before the pty.** A terminal keybinding
    (built in since always, and also written into this machine's
    `settings.json` as `User.paste`) eats the key; no byte reaches pi. Not
    fixable from the extension: `alt+v` is bound to the same action on WSL and
    works, or unbind `ctrl+v` in Windows Terminal (`"id": null` on 1.23+,
    `"unbound"` on older). *Lesson:* "the key does nothing" can mean the key
    never arrived; check the terminal before the app.
16. **`/mnt/c` is not `/tmp`.** The compiled host was first cached under
    `tmpdir()`, which is a Linux filesystem path Windows cannot execute, so the
    "fast host" silently never ran. *Lesson:* an artifact that a Windows
    process must execute has to live on a Windows drive.
17. **A native Wayland clipboard offering only `text/plain;charset=utf-8`
    pasted nothing.** The text branch checked for that type but requested bare
    `text/plain`, which `wl-paste` refuses unless it was advertised; the read
    ended as "Clipboard has nothing to paste" with text on the clipboard.
    *Lesson:* on Wayland, request the exact advertised type — a MIME family is
    not a type.
18. **`wl-paste` failing to reach the compositor was reported as an empty
    clipboard.** Any non-zero exit became `[]`, so a stale `WAYLAND_DISPLAY`
    produced a silent no-op instead of a diagnosis. *Lesson:* "the tool could not
    run" and "the tool answered nothing" are different answers; the message on
    stderr is what separates them.
19. **A viewer's "copy" put a *path* on the clipboard, and paste inserted a
    path into the prompt.** Not a backend bug — a correct reading of a text
    selection — but not what pressing paste on a picture means. Measured on
    COSMIC's viewer: `Ctrl+Shift+C` copies the path, `Ctrl+C` copies nothing.
    *Lesson:* the user's intent can be lost even when the clipboard is read
    correctly; a path to an image file is worth one narrow conversion.

20. **The frame made transcript images disappear.** Padding the image's
    placeholder rows broke pi-tui's row counting, so the picture was cleared on
    the next redraw and the entry showed blank rows. The pending widget looked
    right, which is why the first test missed it. *Lesson:* a component that
    contains an image must not touch the image's rows — they are protocol, not
    padding.

21. **Fullscreen turned every transcript picture into blank rows.** The entry
    was fine in regular mode; the alt-screen renderer's delete-and-re-place
    cycle loses the image on WezTerm. Measured both modes in a captured pty
    before blaming the component. *Lesson:* when "it does not render", test the
    renderer's mode before the content — the same rows were correct.
22. **A component cannot work around a renderer that owns the drawing.** The
    fix is a text fallback chosen by mode, not another row hack.

## Working on it

```
npm install            # dev deps (pi, pi-tui, typescript, @types/node)
npm test               # 155 tests, no PowerShell, no display needed
npx tsc --noEmit       # must stay clean; tsconfig is strict + noUncheckedIndexedAccess
```

Run it against the checkout while developing:

```
pi install ~/projects/pi-clipboard        # dev copy
/ reload                                 # or just restart pi
```

Only one entry per extension. If the published tag is also configured, remove one
or the paste key is registered twice.

Verifying by hand — the whole point of the package is the Windows path, so test
it there:

```bash
# put a bitmap on the Windows clipboard
powershell.exe -NoProfile -Command '
  Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing
  $b = New-Object System.Drawing.Bitmap 320,200
  $g = [System.Drawing.Graphics]::FromImage($b); $g.Clear("Teal"); $g.Dispose()
  [System.Windows.Forms.Clipboard]::SetImage($b)'
```

then press the paste key in pi: a spinner, then a marker, then a preview with the
real dimensions. `/clipboard-doctor` prints the plan and the tools it found.

**Beware the other direction too:** other processes overwrite the clipboard
constantly during development. Half the confusing test results while building this
were a browser or another agent putting text on the clipboard between steps.
Check what is actually there before believing a failure:

```bash
node --experimental-strip-types -e '
  const { readClipboard } = await import("./src/clipboard.ts");
  const { createWindowsBridge } = await import("./src/windows-bridge.ts");
  const w = createWindowsBridge();
  console.log(await readClipboard({ windows: w })); w.dispose();'
```

## Testing conventions

- No PowerShell, no display, no real clipboard in tests. `readClipboard` takes
  `windows`, `run` and `environment` so a test can drive every branch.
- `test/routing.test.ts` covers the read *decisions* (which backend wins, what a
  failure versus an empty clipboard means) using `noTools`, a runner that reports
  every binary as missing.
- Table-driven on `planBackends()`: platform rules are asserted as data, which is
  why the WSL-first rule is a test and not a comment.
- Protocol parsing (`decodeResponse`, `parsePasteResponse`,
  `parseHistoryResponse`) is tested without spawning anything. A malformed
  history entry must be skipped, not hide the other entries, and the `index` a
  picker sends back must stay the position in the daemon's array.
- Anything touching `src/` must not use TypeScript parameter properties
  (`constructor(private x: string)`) — Node's strip-only mode rejects them. This
  bit twice.

## Daemon protocol

Two hosts speak one protocol: `scripts/clipboard-daemon.cs` (compiled and
cached, the default) and `scripts/clipboard-daemon.ps1` (fallback). One request
per stdin line, exactly one response line each. Payloads are UTF-8 base64 so a
response can never contain a newline.

| Request | Response |
|---|---|
| `PING` | `PONG` |
| `PASTE` | `image <b64 png>` \| `files <paths>` \| `text <content>` \| `NONE` |
| `IMAGE` / `TEXT` / `FILES` | one kind only, or `NONE` |
| `HISTORY` | JSON array of `{kind, preview}` |
| `HISTORYPICK <n>` | same shape as `PASTE` |
| `MIRROR ON\|OFF` | `on` / `off` (compiled host only; the PS host answers `UNAVAILABLE`) |
| `SHUTDOWN` | closes the loop |

`OK <b64>` wraps a payload, `UNAVAILABLE <b64>` means the Windows build lacks the
API (history off, LTSC), `ERR <b64>` is a failure. `decodeResponse` turns `NONE`
into the empty string — returning the literal would paste the word "NONE".

Requests are serialised through a promise chain: one line in, one line out cannot
demultiplex concurrent requests.

## Releasing

Version lives in `package.json`, and `CHANGELOG.md` gets a `## [0.0.N]` entry
(pi shows it after an update). The repo is **SHA-256**; a SHA-1 clone cannot
push to it.

```
# edit, then
npx tsc --noEmit && npm test
git add -A && git commit -m "…"
git tag -a v0.0.N -m "…"
git push origin master && git push origin v0.0.N
```

`git push` of the tag runs `.github/workflows/publish.yml`, which publishes to
npm through **trusted publishing** (OIDC, `id-token: write`; no token secret).
**GitHub Actions cannot check out this repository with `actions/checkout`:** it
initialises a SHA-1 worktree and GitHub answers `mismatched algorithms` (or
`couldn't find remote ref <64-hex>`), because the repo is SHA-256. Both workflows
clone with `git clone` instead, which negotiates the object format. The
alternative is migrating the repo to SHA-1.

Configure it on npmjs.com under the package's Settings -> Trusted publishing:
user/org `ZioTino`, repository `pi-clipboard`, workflow `publish.yml`, and leave
the environment name blank unless the workflow declares one. `prepublishOnly`
runs typecheck and tests again. `pi install npm:pi-clipboard` then picks it up, and the
`pi-package` keyword lists it at <https://pi.dev/packages>.

**Publishing needs a credential with the right scope and bypass.** A granular
token created for a scope (`@ziotino`) cannot publish an unscoped package at all,
and `bypass_2fa: false` makes every publish demand a 2FA code. Check with the
registry (redacting the token): `curl -H "Authorization: Bearer $TOKEN"
https://registry.npmjs.org/-/npm/v1/tokens` lists `bypass_2fa`, `permissions` and
`scopes`. A token with `scopes: @ziotino` was the actual cause here, and the 403
message only mentioned 2FA.

npm refuses `PUT` with

```
403 ... Two-factor authentication or granular access token with bypass 2fa
enabled is required to publish packages
```

even after `npm login` with an OTP: the login code authenticates the session,
not the publish, and a token in `~/.npmrc` makes npm skip the OTP prompt. Use a
**classic Automation token** (bypasses 2FA, also what `NPM_TOKEN` needs) or run
`npm publish --otp=<code>` with a fresh code. A granular token only works if it
has "Bypass 2FA" enabled.

`gh` (keyring auth) can create the GitHub release for the tag:

```
gh release create v0.0.N --title v0.0.N --notes-from-tag
```

Author identity for this repo is set **locally** to
`ZioTino <39855999+ZioTino@users.noreply.github.com>` — the GitHub noreply
address, so commits link to the account without exposing a personal address.
Commits before 0.0.19 (and the 0.0.18 tarball's AGENTS.md) still carry the old
personal address; that is permanent unless history is rewritten, which would
also invalidate published provenance links.

## Status

0.0.19 is published. Privacy cleanup: generic paths and distro in the tests, no
commit email written down in this file.

0.0.18 is published. Documentation release: the README now only covers
installing and using the extension; the investigations and internals stay in
this file.

0.0.17 is published. Packaging release: npm metadata for the Pi package gallery,
CHANGELOG for update notes, CI, and npm trusted publishing. No behaviour change.

0.0.16 is published. `/clipboard-doctor` prints the loaded extension version, so
"did my `/reload` take effect?" is answerable instead of guessed.

0.0.15 is published. The sent transcript entry tiles multiple images side by
side (the same grid and wrap as the pre-send preview) instead of stacking them.

0.0.14 is published. The pending preview tiles several images side by side and
wraps when the width runs out; each tile is its caption over its picture.

0.0.13 is published. The preview/entry edge is sized to its content instead of
the terminal, and the picture is 28 cells wide by default (`imageCells`, 8–120).

0.0.12 is published. The sent image is drawn again in fullscreen (smaller, and
inside a closed frame), directly under the user's message; the 0.0.8 caption
fallback was based on a 0.0.6 measurement and is gone.

0.0.10 is published. In fullscreen the pending preview's frame now closes
around the picture (the alt-screen paints images after text, so the bars cannot
erase it); regular mode keeps the open sides the renderer needs.

0.0.9 made the edge follow the user surface's style (`tidy.userMessageStyle`,
falling back to `tidy.style`), so a setup can frame your messages and pasted
images while tool boxes stay rails. The fullscreen caption fallback from 0.0.8
is unchanged.

0.0.7 fixed the 0.0.6 edge, which padded the rows an image covers and so made
transcript pictures vanish (`Attached 1 image` over blank rows); image rows now
pass through untouched.

0.0.6 added the edge itself: the preview and transcript image follow pi-tidy's
`style` and `messageBorderColors.user` (rail by default, `border` colour without
tidy), and `frameImages=false` turns it off.
0.0.3 added the compiled Windows host (~4× faster start), the clipboard-history
mirror, right-click removal with a footer confirmation, and the Windows Terminal
paste-key hint.

Working: image paste with preview and durability, Windows clipboard history
picker and mirroring, live progress, image removal by right click on the
preview, by marker, or by command, text and file pasting, `/clipboard-doctor`.

Known limits, deliberate rather than hidden:

- **macOS** is untested. The native helper is the primary path there and it is
  believed to work, but nothing verified it on real hardware.
- **Linux desktop**: the native Wayland path (`wl-paste` with a data-control
  source, image and text) is verified on COSMIC/`cosmic-comp`; X11-only desktops
  with real `xclip`/`xsel` are still untested.
- Marker numbers are monotonic for the session and never reused, so a long session
  drifts to `[Image #20]`. That is preferred over two different pictures sharing
  `#1` in one transcript.
- A marker mid-deletion is protected only down to `[Image #`, 8 characters. A
  deeper backspace drops the image.
- Removing by mouse needs mouse reporting, which pi-tui only enables in
  fullscreen mode. In regular mode the preview keeps the keyboard hint rather
  than offering a gesture that cannot happen.
- Removal is **right click** on the image or its caption, never left click.
  The widget sits directly above the editor, where a left click places the
  cursor or starts a selection; the first shipped version used a left-clickable
  `✕` and was too easy to trigger by accident. There is no visible `✕` any
  more: the hint on the title line is the affordance. pi-tui's own
  right-click-to-paste handler only runs when no component consumed the event,
  and **the right-button press must be claimed** (`{handled: true}`) or the
  renderer never synthesizes a click at all — handling only `click` was the
  first version of this and did not work (see bug 14).
- The right-click removal only works in the fullscreen renderer (mouse
  reporting is only enabled there), which is the default in pi 1.10.
- The clipboard mirror is only in the compiled host. PowerShell cannot run the
  watcher (see the findings), so a machine that fell back to it gets the old
  behaviour: WSL copies work but stay out of Win+V.
- Captions use the `dim` theme token, which is very faint on a dark background —
  legible in the reported screenshot only because the image behind it is dark.
  Worth revisiting as `muted` if it proves hard to read.
