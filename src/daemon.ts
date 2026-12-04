/**
 * The PowerShell clipboard daemon.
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

import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const SCRIPT_FILE = "clipboard-daemon.ps1";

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

export class ClipboardDaemonError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClipboardDaemonError";
  }
}

interface Waiter {
  resolve: (line: string) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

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
  private readonly scriptPath: string;

  constructor(scriptPath: string) {
    this.scriptPath = scriptPath;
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

  private async spawnAndWaitForReady(): Promise<void> {
    const scriptPath = toWindowsPath(this.scriptPath);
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

    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-STA",
        "-ExecutionPolicy",
        "Bypass",
        "-EncodedCommand",
        encoded,
      ],
      {
        // A Windows binary launched from WSL cannot start when the working
        // directory is a `\\wsl.localhost\...` path longer than MAX_PATH, and
        // clipboard tools do not care about the cwd. pi's own clipboard
        // command runner uses the same guard.
        cwd: "/",
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      },
    ) as ChildProcessWithoutNullStreams;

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

/** Resolve the daemon script next to this module, whether run from src or npm. */
export function defaultScriptPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  // src/daemon.ts -> ../scripts/clipboard-daemon.ps1
  return join(here, "..", "scripts", SCRIPT_FILE);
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

export function getClipboardDaemon(scriptPath = defaultScriptPath()): ClipboardDaemon {
  if (!sharedDaemon) {
    sharedDaemon = new ClipboardDaemon(scriptPath);
  }
  return sharedDaemon;
}

/** Kill the shared daemon (tests, shutdown). */
export function disposeClipboardDaemon(): void {
  sharedDaemon?.dispose();
  sharedDaemon = null;
}
