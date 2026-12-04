# pi-clipboard

Clipboard **image paste** for the [pi coding agent](https://github.com/earendil-works/pi).
A keypress reads the system clipboard, attaches a real image to the message, and
shows it inline.

This file is the project's engineering record: the measured facts the code is
built on, the bugs that were found and why they happened, and the rules that keep
them from coming back. Read it before changing anything under `src/`.

Repository: <https://github.com/ZioTino/pi-clipboard> · install with
`pi install git:github.com/ZioTino/pi-clipboard@v0.0.2`

## Shape

| | |
|---|---|
| Language | TypeScript, run through pi's jiti loader (no build step) |
| Runtime deps | none — pi and pi-tui are peer dependencies |
| Peer floor | `@earendil-works/pi-coding-agent` / `pi-tui` `>=1.6.0` (developed against 1.8.0) |
| Tests | `npm test` — 78 tests, `node --test` with type stripping |
| Size | `src/` ~3.4k lines, `test/` ~850, `scripts/clipboard-daemon.ps1` 263 |

`src/` by responsibility:

```
daemon.ts         resident PowerShell process: protocol, framing, lifecycle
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

## Working on it

```
npm install            # dev deps (pi, pi-tui, typescript, @types/node)
npm test               # 78 tests, no PowerShell, no display needed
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

`scripts/clipboard-daemon.ps1`, one request per stdin line, exactly one response
line each. Payloads are UTF-8 base64 so a response can never contain a newline.

| Request | Response |
|---|---|
| `PING` | `PONG` |
| `PASTE` | `image <b64 png>` \| `files <paths>` \| `text <content>` \| `NONE` |
| `IMAGE` / `TEXT` / `FILES` | one kind only, or `NONE` |
| `HISTORY` | JSON array of `{kind, preview}` |
| `HISTORYPICK <n>` | same shape as `PASTE` |
| `SHUTDOWN` | closes the loop |

`OK <b64>` wraps a payload, `UNAVAILABLE <b64>` means the Windows build lacks the
API (history off, LTSC), `ERR <b64>` is a failure. `decodeResponse` turns `NONE`
into the empty string — returning the literal would paste the word "NONE".

Requests are serialised through a promise chain: one line in, one line out cannot
demultiplex concurrent requests.

## Releasing

Version lives in `package.json`. The repo is **SHA-256**; a SHA-1 clone cannot
push to it.

```
# edit, then
npx tsc --noEmit && npm test
git add -A && git commit -m "…"
git tag -a v0.0.N -m "…"
git push origin master && git push origin v0.0.N
pi install git:github.com/ZioTino/pi-clipboard@v0.0.N
```

A GitHub *Release* needs an API token; an SSH key can push a tag but cannot create
one. The tag alone is enough for `pi install`.

Author identity for this repo is set locally to
`ZioTino <m.chiodaiolo@gmail.com>` (a public personal address, so it is in the
history permanently).

## Status

0.0.2 is published. Working: image paste with preview and durability, Windows
clipboard history picker, live progress, image removal, text and file pasting,
`/clipboard-doctor`.

Known limits, deliberate rather than hidden:

- **macOS** is untested. The native helper is the primary path there and it is
  believed to work, but nothing verified it on real hardware.
- **Linux desktop** beyond this WSL box is untested with real `xclip`/`wl-paste`.
- Marker numbers are monotonic for the session and never reused, so a long session
  drifts to `[Image #20]`. That is preferred over two different pictures sharing
  `#1` in one transcript.
- A marker mid-deletion is protected only down to `[Image #`, 8 characters. A
  deeper backspace drops the image.
- Captions use the `dim` theme token, which is very faint on a dark background —
  legible in the reported screenshot only because the image behind it is dark.
  Worth revisiting as `muted` if it proves hard to read.
