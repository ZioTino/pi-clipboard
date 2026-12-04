/**
 * Running clipboard helper commands.
 *
 * Every clipboard tool on Linux is an ordinary command that writes the
 * selection to stdout, so this is the whole portability layer for them. Two
 * details in here are not incidental:
 *
 * 1. **Detached spawn.** `xclip` and `wl-copy` fork a daemon that keeps the
 *    selection alive after the command exits. If that daemon stays in pi's
 *    process group, a `ctrl+z` (SIGTSTP to the group) stops the clipboard
 *    owner and the user's clipboard silently dies. pi's own runner detaches for
 *    this exact reason.
 * 2. **`cwd: "/"`.** WSL cannot start a Windows binary from a `\\wsl.localhost`
 *    cwd whose path exceeds MAX_PATH, and clipboard tools do not care about the
 *    working directory. Using `/` removes a whole class of failure.
 */

import { spawn } from "node:child_process";

/** Default per-command deadline. A hung X server must not hold the paste key. */
export const DEFAULT_TIMEOUT_MS = 4_000;
/** Images are larger than text; the cap still bounds a runaway read. */
export const MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export interface RunOptions {
  input?: Buffer | string;
  timeoutMs?: number;
  maxBufferBytes?: number;
}

export interface RunResult {
  /** Exit code, or null when the command was killed or never started. */
  code: number | null;
  stdout: Buffer;
  stderr: string;
  /** True when the binary does not exist on this machine. */
  missing: boolean;
  /** True when the command was killed for exceeding its deadline. */
  timedOut: boolean;
}

/**
 * Run one clipboard command and collect its output.
 *
 * Never rejects: a missing binary, a non-zero exit, and a timeout are all
 * ordinary answers that the caller distinguishes. That is deliberate — on a
 * machine with `xsel` but no `xclip`, "xclip is not installed" is a routing
 * decision, not an error to report.
 */
export function runClipboardCommand(command: string, args: string[], options: RunOptions = {}): Promise<RunResult> {
  return new Promise<RunResult>((resolve) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxBufferBytes = options.maxBufferBytes ?? MAX_BUFFER_BYTES;
    const chunks: Buffer[] = [];
    let length = 0;
    let settled = false;
    let timedOut = false;
    let stderr = "";

    const finish = (code: number | null, missing = false): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(chunks, length), stderr, missing, timedOut });
    };

    let child;
    try {
      child = spawn(command, args, {
        stdio: ["pipe", "pipe", "pipe"],
        cwd: "/",
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch {
      finish(null, true);
      return;
    }

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      finish(null);
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (error: NodeJS.ErrnoException) => finish(null, error.code === "ENOENT"));
    child.on("close", (code) => finish(code));
    child.stdout?.on("data", (chunk: Buffer) => {
      length += chunk.length;
      if (length > maxBufferBytes) {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
        finish(null);
        return;
      }
      chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      // Bounded: some tools are chatty about a missing display and this is
      // only ever used to build an error message.
      if (stderr.length < 4000) stderr += chunk.toString("utf8");
    });
    child.stdin?.on("error", () => {
      // A writer may exit before consuming stdin; the exit code decides.
    });
    child.stdin?.end(options.input);
  });
}

/** Whether a command exists in PATH, without running it. */
export async function commandExists(command: string): Promise<boolean> {
  // `command -v` is a shell builtin, so this needs a shell even for one word.
  const result = await runClipboardCommand("sh", ["-c", `command -v ${JSON.stringify(command)}`], {
    timeoutMs: 1500,
  });
  return result.code === 0 && result.stdout.length > 0;
}
