/**
 * The resident Windows clipboard process.
 *
 * ## Why a daemon and not one `powershell.exe` call per paste
 *
 * Measured on this machine: a bare `powershell.exe -NoProfile -Command 1`
 * costs 0.7–1.6 s, and a WinForms image read on top of that costs another
 * 0.3 s. That price is paid per invocation, because PowerShell has to start,
 * load WinForms, and JIT the same script every time. On a keypress it is
 * unusable: `ctrl+v` would freeze the editor for two seconds on every paste.
 *
 * One long-lived process turns those costs into a one-time startup: after
 * `READY`, a text read is ~2 ms and an image read is 5–70 ms (the spread is
 * GDI+ PNG encoding, not IPC). The daemon is started lazily — the first paste
 * pays the startup, and it is started in the background at session start so
 * the first paste usually does not.
 *
 * ## Two hosts, one protocol
 *
 * Startup is still the expensive part, and re-measuring it showed it is almost
 * entirely PowerShell's own interpreter startup, not the clipboard work:
 *
 * | host | first line after spawn |
 * |---|---|
 * | `powershell.exe` reading a script over the 9p share | 1.5–3.3 s |
 * | `powershell.exe`, script on `C:` | 1.2–1.7 s |
 * | `powershell.exe -Command 1` (interpreter floor) | 0.7–1.0 s |
 * | compiled .NET Framework exe on `C:` | 0.33–0.53 s |
 *
 * So the preferred host is `scripts/clipboard-daemon.cs`, compiled once with
 * the `csc.exe` that ships inside .NET Framework and cached on the Windows
 * system drive. It is ~4× faster to reach READY and needs no interpreter. The
 * PowerShell script stays as the fallback: `csc.exe` is missing on some
 * stripped installs and may be removed by policy, and a slow paste beats no
 * paste.
 *
 * ## Why stdin/stdout line protocol
 *
 * `-EncodedCommand` takes a base64 UTF-16LE script on the command line, so the
 * script needs no file on disk, no execution-policy bypass that touches the
 * filesystem, and no path translation between WSL and Windows. The encoding
 * also sidesteps quoting: the script contains PowerShell, C#, quotes, and
 * newlines, all of which survive base64 intact.
 *
 * ## Why base64 for payloads
 *
 * Clipboard text can contain newlines and NULs; image bytes contain anything.
 * One line per response means the framing is trivial and a payload can never
 * be mistaken for a response boundary. Every payload is UTF-8 base64 inside
 * the line.
 */

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { ensureHost, findCompiler, hostCacheDirectory, type BuildOptions } from "./host-build.ts";

const SCRIPT_FILE = "clipboard-daemon.ps1";
const SOURCE_FILE = "clipboard-daemon.cs";

/**
 * How long a freshly spawned daemon may take to print READY.
 *
 * Generous on purpose: the process is started through a bootstrap that reads
 * the script over the WSL 9p share, and a cold Windows filesystem plus a cold
 * .NET assembly load costs 1.5-6 s (measured). This deadline only has to be
 * longer than that, because nothing waits on it in the common case — the
 * daemon is pre-warmed at session start.
 */
const STARTUP_TIMEOUT_MS = 30_000;
/** How long one request may take once the daemon is up. */
const REQUEST_TIMEOUT_MS = 10_000;
/**
 * How long an idle daemon is kept alive. Windows tears the process down if the
 * session goes away, so this is about not leaking one process per pi session
 * when the user stops pasting. Re-starting costs ~1.5 s, which is why this is
 * generous rather than tight.
 */
const IDLE_TIMEOUT_MS = 30 * 60_000;
/**
 * How long the one-time compile of the C# host may take. Measured at 6.4 s for
 * a cold `csc.exe` on this machine; the deadline exists so a wedged compiler
 * falls back to PowerShell instead of hanging the warm-up.
 */
const BUILD_TIMEOUT_MS = 90_000;

export class ClipboardDaemonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClipboardDaemonError";
  }
}

/** A one-line message for anything thrown, including non-Errors. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface Waiter {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One way to start a clipboard host: a command and its arguments. */
interface SpawnHost {
  command: string;
  args: string[];
  cwd?: string;
}

export interface HostOptions {
  /**
   * The `.cs` source of the compiled host. Defaults to the file next to the
   * PowerShell fallback; `null` disables the compiled path entirely.
   */
  sourcePath?: string | null;
  /** Force one host. Used by tests and by `/clipboard host=...`. */
  host?: "auto" | "compiled" | "powershell";
  /** Injected in tests. */
  compiler?: string;
  /** Injected in tests. */
  buildRun?: BuildOptions["run"];
}

type ResolvedHostOptions = { scriptPath: string } & HostOptions;

/**
 * A single resident PowerShell process.
 *
 * Not thread-safe by construction: {@link request} serialises through a
 * promise chain, because the daemon protocol is one request in flight at a
 * time (a line-oriented stdin cannot demultiplex concurrent replies).
 */
export class ClipboardDaemon {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<void> | null = null;
  private buffer = "";
  private waiters: Waiter[] = [];
  private stderr = "";
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private readonly options: ResolvedHostOptions;
  /** Which host actually answered READY; null until one has. */
  private activeHost: "compiled" | "powershell" | null = null;
  /**
   * Why the compiled host is not in use, when it is not.
   *
   * A silent fall back to PowerShell is the confusing case: everything works,
   * only two seconds slower, and nothing says why. `/clipboard-doctor` reports
   * this so "the fast path did not build" is visible without reading source.
   */
  lastBuildReason: string | null = null;

  constructor(scriptPath: string, options: HostOptions = {}) {
    this.options = { scriptPath, ...options };
  }

  /** The host in use, for the doctor command and for progress messages. */
  get host(): "compiled" | "powershell" | null {
    return this.activeHost;
  }

  /** Whether a daemon process is currently resident (ready or starting). */
  get isRunning(): boolean {
    return this.child !== null && !this.disposed;
  }

  /**
   * Start the daemon if it is not running, and resolve once it answered READY.
   * Concurrent callers share one startup.
   */
  async start(): Promise<void> {
    if (this.disposed) {
      throw new ClipboardDaemonError("clipboard daemon was disposed");
    }
    if (this.ready) {
      return this.ready;
    }
    this.ready = this.spawnAndWaitForReady();
    // A failed startup must not poison every later attempt: clearing `ready`
    // lets the next paste retry, which matters because the common startup
    // failure is transient (Windows interop not up yet, WSL fewm).
    try {
      await this.ready;
    } catch (error) {
      this.ready = null;
      throw error;
    }
  }

  /**
   * Start whichever host can answer.
   *
   * The compiled host is tried first because it is ~4x faster to READY; a
   * failure at any point (no compiler, a compiler that refuses to run, a
   * binary Windows will not execute) falls through to PowerShell rather than
   * failing the paste. `this.ready` is only cleared by a total failure, so a
   * later paste retries both in order.
   */
  private async spawnAndWaitForReady(): Promise<void> {
    const compiled = await this.resolveCompiledHost();
    if (compiled) {
      try {
        await this.spawnHost({ command: compiled, args: [], cwd: "/" }, "compiled");
        return;
      } catch (error) {
        // A stale or blocked binary must not cost the paste: drop it and
        // fall through to the script host.
        this.lastBuildReason = `compiled host failed: ${describeError(error)}`;
      }
    }
    await this.spawnHost(this.powershellCommand(), "powershell");
  }

  /**
   * Build or locate the compiled host, returning the path Windows can execute.
   *
   * Returns null when it cannot be built. The build runs once per source
   * revision and is cheap afterwards (one hash comparison).
   */
  private async resolveCompiledHost(): Promise<string | null> {
    if (this.options.host === "powershell") return null;
    if (!this.options.sourcePath) return null;
    try {
      // The compiler is given the UNC form; Node reads the file through the
      // Linux path, because `readFileSync("\\wsl.localhost\...")` from inside
      // WSL fails with ENOENT — Windows-only path syntax, Linux file APIs.
      const sourceOnWindows = toWindowsPath(this.options.sourcePath);
      const cache = hostCacheDirectory(process.platform, process.env);
      if (!cache) return null;
      const output = join(cache, "pi-clipboard-host.exe");
      // The compiler has to be invoked with a Windows path, and from a
      // directory that is not a UNC share: `csc.exe` refuses a `\\wsl.localhost`
      // working directory (the same MAX_PATH/UNC class of failure the daemon
      // bootstrap exists to avoid).
      const compiler = this.options.compiler ?? findCompiler(process.platform, process.env);
      if (!compiler) {
        this.lastBuildReason = "csc.exe not found (no .NET Framework 4 compiler)";
        return null;
      }
      const result = await ensureHost({
        sourcePath: this.options.sourcePath,
        sourcePathOnWindows: sourceOnWindows,
        outputPath: output,
        compiler,
        workDirectory: process.platform === "linux" ? "/" : process.cwd(),
        run: this.options.buildRun,
      });
      if (!result.ok) {
        this.lastBuildReason = result.reason ?? "build failed";
        return null;
      }
      // Spawned through Node's Linux side, an executable must be named by its
      // Linux path: `spawn("C:\\Windows\\...")` from WSL fails with ENOENT even
      // though Windows accepts it (measured). The `/mnt/c/...` form is what
      // the interop layer translates, and it is also the only form that works
      // when the binary lives on the 9p share.
      return output;
    } catch (error) {
      this.lastBuildReason = describeError(error);
      return null;
    }
  }

  /** The PowerShell fallback: bootstrap script that reads the .ps1 over 9p. */
  private powershellCommand(): SpawnHost {
    const scriptPath = toWindowsPath(this.options.scriptPath);
    // Why a bootstrap instead of `-EncodedCommand <script>` or `-File`:
    //
    // - `-EncodedCommand` caps out at ~14.7k encoded characters through the
    //   WSL interop layer. Past it, `powershell.exe` exits 1 with a bare
    //   "/mnt/c/.../powershell.exe: Invalid argument" and no PowerShell error
    //   at all (measured by bisecting on script length; the cap is in the
    //   interop argv marshalling, not in PowerShell). The daemon script is
    //   ~10 kB of UTF-16, i.e. ~26k encoded, so it cannot go this way.
    // - `-File \\wsl.localhost\...` is refused: a script on a UNC share is
    //   treated as downloaded content and blocked by the default execution
    //   policy, and `-ExecutionPolicy Bypass` on the command line does not
    //   lift that for UNC paths (measured).
    // - The bootstrap below is ~200 characters, comfortably under the cap, and
    //   it reads the script with .NET's own file API (which bypasses the
    //   PowerShell script-file policy) before evaluating it. The path is
    //   embedded as a single-quoted literal with quotes doubled, so a path
    //   containing a quote cannot break out.
    const quoted = scriptPath.replaceAll("'", "''");
    const bootstrap =
      `$ErrorActionPreference='Stop';` +
      `$p='${quoted}';` +
      `$s=[System.IO.File]::ReadAllText($p,[System.Text.Encoding]::UTF8);` +
      `Invoke-Expression $s`;
    const encoded = Buffer.from(bootstrap, "utf16le").toString("base64");
    return {
      command: "powershell.exe",
      args: [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encoded,
      ],
    };
  }

  /** Spawn one host and wait for its READY line. */
  private async spawnHost(host: SpawnHost, kind: "compiled" | "powershell"): Promise<void> {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(host.command, host.args, {
        // A Windows binary launched from WSL cannot start when the working
        // directory is a `\\wsl.localhost\...` path longer than MAX_PATH, and
        // clipboard tools do not care about the cwd. pi's own clipboard
        // command runner uses the same guard.
        cwd: host.cwd ?? "/",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    } catch (error) {
      throw new ClipboardDaemonError(`could not start ${kind} host: ${describeError(error)}`);
    }

    this.child = child;
    this.stderr = "";
    this.buffer = "";

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      // PowerShell writes progress and non-terminating noise to stderr. Keep
      // the tail so a startup failure can say what actually happened instead
      // of a bare "exited with code 1".
      this.stderr = (this.stderr + chunk).slice(-4000);
    });
    child.on("error", (error: Error) => this.onExit(error));
    child.on("close", () => this.onExit(new ClipboardDaemonError("clipboard daemon exited")));
    child.stdin.on("error", () => {
      // A daemon that dies mid-write surfaces through `close`; writing to a
      // dead pipe is not interesting on its own.
    });

    const firstLine = await this.nextLine(STARTUP_TIMEOUT_MS, "startup");
    if (firstLine.trim() !== "READY") {
      this.kill();
      throw new ClipboardDaemonError(
        `clipboard daemon did not announce READY (got: ${firstLine.slice(0, 200)})`,
      );
    }
    this.activeHost = kind;
    this.touch();
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      const waiter = this.waiters.shift();
      if (waiter) {
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      }
    }
  }

  private onExit(error: Error): void {
    const pending = this.waiters;
    this.waiters = [];
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.child = null;
    this.ready = null;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private nextLine(timeoutMs: number, what: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new ClipboardDaemonError(`clipboard daemon ${what} timed out after ${timeoutMs}ms`));
        }, timeoutMs),
      };
      this.waiters.push(waiter);
    });
  }

  /**
   * Send one command and return its decoded payload.
   *
   * Commands are serialised: the protocol has one response line per request,
   * so two in-flight requests would swap answers. A caller waiting behind
   * another paste is fine — the daemon answers in milliseconds.
   */
  async request(command: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<string> {
    const run = async (): Promise<string> => {
      await this.start();
      const child = this.child;
      if (!child) throw new ClipboardDaemonError("clipboard daemon is not running");
      this.touch();
      const line = this.nextLine(timeoutMs, command);
      child.stdin.write(command + "\n");
      return decodeResponse(await line);
    };
    // Chain onto the queue, and keep the queue alive when a request rejects so
    // one failure does not wedge every later request.
    const result = this.queue.then(run, run);
    this.queue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.disposed) return;
    this.idleTimer = setTimeout(() => this.kill(), IDLE_TIMEOUT_MS);
    // Never keep pi's event loop alive just for the idle reaper.
    this.idleTimer.unref?.();
  }

  /** Terminate the daemon. Safe to call repeatedly. */
  kill(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const child = this.child;
    this.child = null;
    this.ready = null;
    if (!child) return;
    try {
      child.stdin.end();
    } catch {
      // Already gone.
    }
    try {
      child.kill();
    } catch {
      // Already gone.
    }
  }

  /** Terminal use: kill and refuse to restart. */
  dispose(): void {
    this.disposed = true;
    this.kill();
  }
}

/**
 * Decode one daemon response line.
 *
 * `OK <base64>` is a payload, `NONE` is an empty clipboard, `UNAVAILABLE
 * <base64>` is "this Windows build does not have that API", and `ERR <base64>`
 * is a failure. `PONG` has no payload and is returned verbatim so a health
 * check can assert on it.
 */
export function decodeResponse(line: string): string {
  if (line === "PONG") return line;
  // A bare `NONE` is "the clipboard answered and is empty". It has to decode to
  // the empty string, not to the literal "NONE", because every caller treats a
  // falsy payload as nothing-to-paste; returning the literal would make the
  // paste handler insert the word NONE into the draft.
  if (line === "NONE" || line === "OK") return "";
  const space = line.indexOf(" ");
  if (space < 0) return line;
  const status = line.slice(0, space);
  const payload = line.slice(space + 1);
  let decoded: string;
  try {
    decoded = Buffer.from(payload, "base64").toString("utf8");
  } catch {
    decoded = payload;
  }
  switch (status) {
    case "OK":
      return decoded;
    case "NONE":
      return "";
    case "UNAVAILABLE":
      throw new ClipboardDaemonError(`Windows clipboard API unavailable: ${decoded}`);
    case "ERR":
      throw new ClipboardDaemonError(decoded);
    default:
      return line;
  }
}

/** Resolve a script next to this module, whether run from src or npm. */
export function defaultScriptPath(): string {
  return join(scriptsDirectory(), SCRIPT_FILE);
}

/** The compiled host's source, next to the PowerShell fallback. */
export function defaultSourcePath(): string {
  return join(scriptsDirectory(), SOURCE_FILE);
}

function scriptsDirectory(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/daemon.ts -> ../scripts/
  return join(here, "..", "scripts");
}

/**
 * Translate a WSL path into the `\\wsl.localhost\<distro>\...` form Windows
 * tools understand.
 *
 * Done by hand rather than through `wslpath -w` because this runs on the paste
 * path: spawning a helper to learn a path we can derive costs more than the
 * derivation, and `wslpath` can hang when the distro is under load. The pieces:
 * `/home/tino/x` on distro `archlinux` becomes
 * `\\wsl.localhost\archlinux\home\tino\x`. The distro name comes from
 * `WSL_DISTRO_NAME`, which WSL always sets; without it the share cannot be
 * named correctly, so that is a startup error rather than a wrong path.
 */
export function toWindowsPath(linuxPath: string): string {
  if (process.platform !== "linux") return linuxPath;
  const distro = process.env.WSL_DISTRO_NAME;
  if (!distro) {
    throw new ClipboardDaemonError(
      "WSL_DISTRO_NAME is not set; cannot reach the Windows clipboard bridge",
    );
  }
  const relative = linuxPath.replace(/^\/+/, "").split("/").join("\\");
  return `\\\\wsl.localhost\\${distro}\\${relative}`;
}

/** One daemon per pi process; every session and subagent shares it. */
let sharedDaemon: ClipboardDaemon | null = null;

export function getClipboardDaemon(
  scriptPath = defaultScriptPath(),
  options: HostOptions = {},
): ClipboardDaemon {
  if (!sharedDaemon) {
    sharedDaemon = new ClipboardDaemon(scriptPath, {
      // Default to the compiled host, but only when its source shipped with
      // this install: an older checkout without the `.cs` falls back to the
      // script without a build attempt.
      sourcePath: options.sourcePath === undefined ? defaultSourcePathOrNull() : options.sourcePath,
      ...options,
    });
  }
  return sharedDaemon;
}

function defaultSourcePathOrNull(): string | null {
  const path = defaultSourcePath();
  try {
    return existsSync(path) ? path : null;
  } catch {
    return null;
  }
}

/** Kill the shared daemon (tests, shutdown). */
export function disposeClipboardDaemon(): void {
  sharedDaemon?.dispose();
  sharedDaemon = null;
}
