/**
 * Compiling and caching the Windows clipboard host.
 *
 * `scripts/clipboard-daemon.cs` is the fast path: a compiled .NET Framework
 * executable reaches its first protocol line in 0.33–0.53 s, against 1.2–3.3 s
 * for `powershell.exe` loading an equivalent script. The cost is that the
 * binary has to exist, and shipping one per Windows architecture in a git repo
 * is worse than building it on the machine that will use it.
 *
 * ## Why `csc.exe`
 *
 * It is part of .NET Framework 4, which is a Windows component on every
 * Windows 10 and 11 install, at
 * `%WINDIR%\Microsoft.NET\Framework64\v4.0.30319\csc.exe`. No SDK, no
 * `dotnet` CLI, no network. Measured compile time on this machine: 6.4 s cold,
 * i.e. once per version, in the background during warm-up.
 *
 * ## Why the output lives on `C:`
 *
 * A Windows executable can be started from the 9p share (`\\wsl.localhost\…`),
 * but every page of it is then read across the WSL filesystem bridge. Measured
 * first-line latency: 0.65–0.84 s from the share against 0.33–0.53 s from
 * `C:`. The binary is a build artifact of this machine, so `%LOCALAPPDATA%` is
 * the right place for it — and it keeps a `node_modules`-installed extension
 * from writing into its own package directory.
 *
 * ## Why a stamp file
 *
 * The cache key is the source file's content hash. Editing the C# during
 * development, or upgrading the extension, produces a new hash and therefore a
 * new binary; an unchanged source reuses the existing one with no compiler
 * invocation at all. A stale binary from an older version would be a
 * genuinely confusing bug — the source says one thing and the process does
 * another — so the hash is checked on every start, not just on install.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface BuildOptions {
  /**
   * The source readable by Node (the Linux path under WSL). The hash is taken
   * from this, because the Linux file APIs cannot open a `\\wsl.localhost\`
   * path — measured: `readFileSync` on the UNC form fails with ENOENT.
   */
  sourcePath: string;
  /** The same file as the Windows path the compiler is given. */
  sourcePathOnWindows?: string;
  /** Where to put the compiled binary. */
  outputPath: string;
  /** The compiler to run. */
  compiler: string;
  /** Directory to invoke the compiler from; a UNC cwd breaks `csc.exe`. */
  workDirectory: string;
  /** Injected in tests. */
  run?: (command: string, args: string[], options: { timeoutMs: number; cwd: string }) => Promise<{
    code: number | null;
    stdout: Buffer;
    stderr: string;
    missing: boolean;
    timedOut: boolean;
  }>;
}

export interface BuildResult {
  ok: boolean;
  /** True when the binary was already current and nothing was compiled. */
  cached: boolean;
  path: string;
  /** Why the build failed, for the doctor command. */
  reason?: string;
}

/** Hash of the source, which is the cache key. */
export function sourceStamp(source: string): string {
  return createHash("sha256").update(source).digest("hex").slice(0, 16);
}

/**
 * Where the compiled host is cached.
 *
 * `%LOCALAPPDATA%\pi-clipboard\` when the Windows path can be derived,
 * otherwise a temp directory. The stamp goes next to the binary so a hash
 * match is one small file read, not a parse of the executable.
 */
export function hostCacheDirectory(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string {
  // Native Windows: LOCALAPPDATA is already a Windows path, and the separator
  // has to stay a backslash — `path.join` under a Linux test runner would
  // produce `C:\Users\x/pi-clipboard`, which Windows does accept but which is
  // not what a Windows-native install would ever write.
  if (platform === "win32") {
    const base = env.LOCALAPPDATA ?? tmpdir();
    return `${base.replace(/[\\/]+$/, "")}\\pi-clipboard`;
  }
  if (platform !== "linux") return join(tmpdir(), "pi-clipboard");

  // WSL: the binary has to live where Windows can execute it, which means a
  // Windows drive, never `/tmp`. `LOCALAPPDATA` is usually absent because
  // WSL does not import it, so the Windows temp directory — always writable
  // by the user and reachable at `/mnt/c/Windows/Temp` — is the anchor.
  const local = env.LOCALAPPDATA;
  if (local) return join(toLinuxPath(local, env), "pi-clipboard");
  const userProfile = env.USERPROFILE;
  if (userProfile) return join(toLinuxPath(userProfile, env), "AppData", "Local", "pi-clipboard");
  // `toLinuxPath` only translates a drive-letter prefix; anything after it is
  // split on backslashes, so the whole path is passed through it.
  const windir = env.WINDIR ?? "C:\\Windows";
  return join(toLinuxPath(`${windir}\\Temp`, env), "pi-clipboard");
}

/**
 * `C:\Users\x` -> `/mnt/c/Users/x`, using the same drive mount WSL uses.
 *
 * Case matters on the Linux side even though it does not on Windows, and WSL
 * mounts drives lowercase (`/mnt/c`). `\\wsl.localhost` paths are returned
 * unchanged: they are already usable from both sides.
 */
export function toLinuxPath(windowsPath: string, env: NodeJS.ProcessEnv): string {
  if (windowsPath.startsWith("\\\\")) return windowsPath;
  const drive = /^([A-Za-z]):[\\/]?/.exec(windowsPath);
  if (!drive) return windowsPath;
  const root = env.WSL_DRIVE_MOUNT_ROOT ?? "/mnt";
  const rest = windowsPath.slice(drive[0].length).split("\\").filter(Boolean).join("/");
  const letter = (drive[1] ?? "c").toLowerCase();
  return rest.length > 0 ? `${root}/${letter}/${rest}` : `${root}/${letter}`;
}

/** The compiler that ships with .NET Framework 4, if it is where it should be. */
export function findCompiler(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): string | null {
  const windir = env.WINDIR ?? (platform === "win32" ? "C:\\Windows" : "/mnt/c/Windows");
  const candidates = [
    join(windir, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
    join(windir, "Microsoft.NET", "Framework", "v4.0.30319", "csc.exe"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Build the host if the cached binary is missing or stale.
 *
 * Never throws: the caller falls back to PowerShell, and a build failure is a
 * reason to be slow, not a reason for `ctrl+v` to stop working.
 */
export async function ensureHost(options: BuildOptions): Promise<BuildResult> {
  const { sourcePath, outputPath, compiler, workDirectory } = options;
  try {
    const source = readFileSync(sourcePath, "utf8");
    const stamp = sourceStamp(source);
    const stampPath = `${outputPath}.stamp`;
    if (existsSync(outputPath) && existsSync(stampPath) && readFileSync(stampPath, "utf8").trim() === stamp) {
      return { ok: true, cached: true, path: outputPath };
    }

    mkdirSync(join(outputPath, ".."), { recursive: true });
    const run = options.run ?? defaultRun;
    // `/optimize` is worth it: it shrinks the binary and speeds the cold start
    // slightly. `/nologo` only removes noise. The two `/r:` references are the
    // complete set the host needs — see the file header for why WinRT is
    // reached by reflection instead of a metadata reference.
    const result = await run(
      compiler,
      [
        "/nologo",
        "/optimize",
        "/target:exe",
        `/out:${toWindowsStylePath(outputPath)}`,
        options.sourcePathOnWindows ?? toWindowsStylePath(sourcePath),
        "/r:System.Windows.Forms.dll",
        "/r:System.Drawing.dll",
      ],
      { timeoutMs: 90_000, cwd: workDirectory },
    );

    if (result.missing) {
      return { ok: false, cached: false, path: outputPath, reason: "compiler not found" };
    }
    if (result.timedOut) {
      return { ok: false, cached: false, path: outputPath, reason: "compiler timed out" };
    }
    if (result.code !== 0 || !existsSync(outputPath)) {
      const detail = result.stderr.trim().split(/\r?\n/).slice(-3).join(" ");
      return { ok: false, cached: false, path: outputPath, reason: `compiler failed: ${detail || `exit ${result.code}`}` };
    }

    writeFileSync(stampPath, `${stamp}\n`, "utf8");
    return { ok: true, cached: false, path: outputPath };
  } catch (error) {
    return {
      ok: false,
      cached: false,
      path: outputPath,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * `csc.exe` wants a Windows path even when it is launched from Linux.
 *
 * The drive mount (`/mnt/c/...`) is not understood by the compiler, but the
 * raw `C:\...` form is, and WSL translates it on the way in.
 */
export function toWindowsStylePath(path: string): string {
  const mount = /^\/mnt\/([a-z])\/(.*)$/i.exec(path);
  if (!mount) return path;
  const rest = (mount[2] ?? "").split("/").join("\\");
  return `${(mount[1] ?? "c").toUpperCase()}:\\${rest}`;
}

async function defaultRun(
  command: string,
  args: string[],
  options: { timeoutMs: number; cwd: string },
): Promise<{ code: number | null; stdout: Buffer; stderr: string; missing: boolean; timedOut: boolean }> {
  const { spawn } = await import("node:child_process");
  return new Promise((resolve) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let stderr = "";
    const finish = (result: { code: number | null; missing: boolean; timedOut: boolean }): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout: Buffer.concat(chunks), stderr });
    };
    const child = spawn(command, args, {
      cwd: options.cwd,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Already gone.
      }
      finish({ code: null, missing: false, timedOut: true });
    }, options.timeoutMs);
    child.on("error", (error: NodeJS.ErrnoException) => {
      finish({ code: null, missing: error.code === "ENOENT", timedOut: false });
    });
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-4000);
    });
    child.on("close", (code) => finish({ code, missing: false, timedOut: false }));
  });
}
