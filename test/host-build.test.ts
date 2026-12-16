import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ensureHost,
  findCompiler,
  hostCacheDirectory,
  sourceStamp,
  toLinuxPath,
  toWindowsStylePath,
} from "../src/host-build.ts";
import { mouseIsAvailable, pasteKeyHint } from "../src/index.ts";

/**
 * The compiled host is the fast path for the Windows clipboard daemon, because
 * `powershell.exe` costs 1.0–1.3 s before a single statement runs (measured).
 * These tests cover the cache-key, path-translation and build-decision logic;
 * the protocol itself is tested in protocol.test.ts and the real process is
 * exercised by hand (a test that compiles C# needs a Windows toolchain).
 */

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "pi-clipboard-host-"));
}

test("the cache key changes when the source changes", () => {
  // A stale binary must never be reused: the source would say one thing and
  // the running process would do another.
  const a = sourceStamp("class A {}");
  const b = sourceStamp("class B {}");
  assert.notEqual(a, b);
  assert.equal(a, sourceStamp("class A {}"), "the same source is stable");
  assert.equal(a.length, 16);
});

test("WSL drive paths translate to the mount WSL uses", () => {
  // The compiled host has to live on a Windows drive, so the translation is on
  // the startup path.
  assert.equal(toLinuxPath("C:\\Users\\tino\\AppData\\Local", {}), "/mnt/c/Users/tino/AppData/Local");
  assert.equal(toLinuxPath("D:\\x", {}), "/mnt/d/x");
  assert.equal(toLinuxPath("C:", {}), "/mnt/c");
  // UNC paths are usable from both sides and must be left alone.
  assert.equal(toLinuxPath("\\\\wsl.localhost\\arch\\home", {}), "\\\\wsl.localhost\\arch\\home");
  // A drive mount elsewhere (some setups use /c) is honoured.
  assert.equal(toLinuxPath("C:\\x\\y", { WSL_DRIVE_MOUNT_ROOT: "/c" }), "/c/c/x/y");
});

test("the compiler argument takes the Windows form of a mount path", () => {
  // `csc.exe` does not understand /mnt/c; it does understand C:\.
  assert.equal(toWindowsStylePath("/mnt/c/Windows/Temp/x.cs"), "C:\\Windows\\Temp\\x.cs");
  assert.equal(toWindowsStylePath("C:\\already\\windows.cs"), "C:\\already\\windows.cs");
  assert.equal(toWindowsStylePath("/home/tino/x.cs"), "/home/tino/x.cs");
});

test("under WSL the cache is on a Windows drive, never /tmp", () => {
  // A binary under /tmp is a Linux filesystem path Windows cannot execute, so
  // a `/tmp` cache would silently disable the compiled host.
  const cache = hostCacheDirectory("linux", { ...process.env, LOCALAPPDATA: undefined, USERPROFILE: undefined, WINDIR: undefined });
  assert.match(cache, /^\/mnt\/[a-z]\//);
  assert.doesNotMatch(cache, /^\/tmp\//);

  assert.equal(
    hostCacheDirectory("linux", { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }),
    "/mnt/c/Users/x/AppData/Local/pi-clipboard",
  );
});

test("native Windows keeps its settings path as-is", () => {
  assert.equal(
    hostCacheDirectory("win32", { LOCALAPPDATA: "C:\\Users\\x\\AppData\\Local" }),
    "C:\\Users\\x\\AppData\\Local\\pi-clipboard",
  );
});

test("the compiler is found next to the .NET Framework install", () => {
  const root = scratch();
  const compiler = join(root, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
  mkdirSync(join(root, "Microsoft.NET", "Framework64", "v4.0.30319"), { recursive: true });
  writeFileSync(compiler, "");
  assert.equal(findCompiler("linux", { WINDIR: root }), compiler);
  // A machine without it reports null rather than a guess, so the caller can
  // fall back to PowerShell deliberately.
  assert.equal(findCompiler("linux", { WINDIR: join(root, "absent") }), null);
});

/** A runner that reports success without touching the filesystem. */
function fakeRun(behaviour: { code: number | null; stderr?: string; missing?: boolean; create?: string }) {
  const calls: Array<{ command: string; args: string[] }> = [];
  const run = async (command: string, args: string[]) => {
    calls.push({ command, args });
    if (behaviour.create) writeFileSync(behaviour.create, "binary");
    return {
      code: behaviour.code,
      stdout: Buffer.alloc(0),
      stderr: behaviour.stderr ?? "",
      missing: behaviour.missing ?? false,
      timedOut: false,
    };
  };
  return { run, calls };
}

test("a current stamp skips the compiler entirely", async () => {
  // The common case on every start after the first: one hash comparison and no
  // process spawn, which is what keeps a warm start at ~0.4 s.
  const dir = scratch();
  const sourcePath = join(dir, "host.cs");
  const outputPath = join(dir, "host.exe");
  writeFileSync(sourcePath, "class Host {}");
  writeFileSync(outputPath, "binary");
  writeFileSync(`${outputPath}.stamp`, `${sourceStamp("class Host {}")}\n`);

  const { run, calls } = fakeRun({ code: 0 });
  const result = await ensureHost({
    sourcePath,
    outputPath,
    compiler: "/csc.exe",
    workDirectory: "/",
    run,
  });

  assert.equal(result.ok, true);
  assert.equal(result.cached, true);
  assert.equal(calls.length, 0, "no compiler invocation for a current binary");
});

test("a stale stamp rebuilds once and records the new hash", async () => {
  const dir = scratch();
  const sourcePath = join(dir, "host.cs");
  const outputPath = join(dir, "host.exe");
  writeFileSync(sourcePath, "class Host { int x; }");
  writeFileSync(outputPath, "old binary");
  writeFileSync(`${outputPath}.stamp`, `${sourceStamp("class Older {}")}\n`);

  const { run, calls } = fakeRun({ code: 0, create: outputPath });
  const result = await ensureHost({
    sourcePath,
    outputPath,
    compiler: "/csc.exe",
    workDirectory: "/",
    run,
  });

  assert.equal(result.ok, true);
  assert.equal(result.cached, false);
  assert.equal(calls.length, 1);
  assert.equal(readFileSync(`${outputPath}.stamp`, "utf8").trim(), sourceStamp("class Host { int x; }"));
  // The references are the complete set the host needs; a missing one would
  // fail the build on a machine with no Windows SDK.
  assert.ok(calls[0]?.args.includes("/r:System.Windows.Forms.dll"));
  assert.ok(calls[0]?.args.includes("/r:System.Drawing.dll"));
});

test("a failing compiler is reported, not thrown", async () => {
  // The caller falls back to PowerShell, so a build failure must be a reason
  // to be slow, never a reason for ctrl+v to stop working.
  const dir = scratch();
  const sourcePath = join(dir, "host.cs");
  writeFileSync(sourcePath, "class Host {}");

  const { run } = fakeRun({ code: 1, stderr: "error CS1002: ; expected" });
  const result = await ensureHost({
    sourcePath,
    outputPath: join(dir, "host.exe"),
    compiler: "/csc.exe",
    workDirectory: "/",
    run,
  });

  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /compiler failed/);
  assert.match(result.reason ?? "", /CS1002/);
});

test("a missing compiler is reported distinctly from a broken build", async () => {
  const dir = scratch();
  const sourcePath = join(dir, "host.cs");
  writeFileSync(sourcePath, "class Host {}");

  const { run } = fakeRun({ code: null, missing: true });
  const result = await ensureHost({
    sourcePath,
    outputPath: join(dir, "host.exe"),
    compiler: "/nope/csc.exe",
    workDirectory: "/",
    run,
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, "compiler not found");
});

test("an unreadable source is a failure, not a crash", async () => {
  const { run } = fakeRun({ code: 0 });
  const result = await ensureHost({
    sourcePath: join(scratch(), "absent.cs"),
    outputPath: join(scratch(), "host.exe"),
    compiler: "/csc.exe",
    workDirectory: "/",
    run,
  });
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /ENOENT/);
  assert.equal(existsSync(result.path), false);
});

test("mouse clicks only reach a widget in the fullscreen renderer", () => {
  // pi-tui enables mouse reporting only for TuiAltScreen; claiming a click
  // works in the regular renderer would be a promise the terminal cannot keep.
  assert.equal(mouseIsAvailable({ mode: "fullscreen" }), true);
  assert.equal(mouseIsAvailable({ mode: "regular" }), false);
  assert.equal(mouseIsAvailable({}), false);
  assert.equal(mouseIsAvailable(null), false);
  assert.equal(mouseIsAvailable(undefined), false);
});

test("the paste-key hint names alt+v under Windows Terminal", () => {
  // Windows Terminal consumes ctrl+v for its own paste action (a keybinding in
  // its settings.json), so the byte never reaches pi. The app-level binding
  // accepts alt+v on WSL too, which makes it the key that works there.
  assert.match(pasteKeyHint({ WT_SESSION: "abc" }), /^alt\+v/);
  // A terminal that does not steal the key keeps the familiar one first.
  assert.match(pasteKeyHint({ TERM_PROGRAM: "WezTerm" }), /^ctrl\+v/);
  assert.match(pasteKeyHint({ WEZTERM_PANE: "1" }), /^ctrl\+v/);
  assert.match(pasteKeyHint({}), /^ctrl\+v/);
  // Every hint must also name the escape hatch for a terminal nobody predicted.
  assert.match(pasteKeyHint({ WT_SESSION: "abc" }), /\/paste/);
});
