/**
 * Which clipboard backend is available on this machine.
 *
 * The detection is deliberately explicit and testable: every function here
 * takes the platform and environment as arguments with `process` as the
 * default, so a test can assert "on WSLg, prefer the Windows bridge" without
 * living on WSLg.
 *
 * ## The WSLg trap this module exists to avoid
 *
 * WSLg bridges the Windows clipboard to Wayland and X11 **for text only**. It
 * exposes `text/plain`, `UTF8_STRING`, and `TEXT` on the Wayland and X11
 * selections, but never `image/png` — measured on WSLg 1.0.79 by setting a
 * bitmap with `System.Windows.Forms.Clipboard::SetImage` and dumping X11
 * `TARGETS`. So `wl-paste --list-types` finds no image, `xclip -t image/png`
 * returns nothing, and a naive "Wayland session → use wl-paste" chain concludes
 * the clipboard has no image. It does — the image is on the *Windows*
 * clipboard, one interop hop away, and no Linux tool can see it.
 *
 * That is why WSL is checked before Wayland: on WSL the Linux clipboard is a
 * lossy view of the Windows one, and the Windows clipboard is the source of
 * truth. `wl-paste`/`xclip` are still tried as a fallback for the case where a
 * Linux app in WSL owns the selection.
 */

export type Platform = NodeJS.Platform;

export interface Environment {
  platform: Platform;
  env: NodeJS.ProcessEnv;
}

export interface BackendPlan {
  /** True when this is WSL with Windows interop reachable. */
  wsl: boolean;
  /** The phrase used in errors and the status line. */
  description: string;
  /**
   * Ordered backend names. The reader stops at the first that answers, so the
   * order is the priority. `windows-bridge` means the resident PowerShell
   * daemon, which is the only route to a screenshot on Windows.
   */
  order: Array<"windows-bridge" | "wl-paste" | "xclip" | "xsel" | "native">;
  /** Windows clipboard history is reachable (WSL with the WinRT API). */
  history: boolean;
}

const WL_CLIPBOARD_TOOLS = ["wl-paste", "wl-copy"] as const;

/**
 * Whether this process runs inside WSL.
 *
 * `WSL_DISTRO_NAME`/`WSL_INTEROP` are set for processes started through
 * `wsl.exe`. A process started by a systemd user service — which is how some
 * terminals launch — does not inherit them, so `/proc/version` (which contains
 * "microsoft" on every WSL kernel) is the fallback. Reading a small file once
 * per session is cheaper than a wrong clipboard backend.
 */
export function isWsl(platform: Platform, env: NodeJS.ProcessEnv, kernelVersion?: string): boolean {
  if (platform !== "linux") return false;
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP || env.WSLENV) return true;
  return /microsoft|wsl/i.test(kernelVersion ?? "");
}

/**
 * Whether a Wayland compositor is in play.
 *
 * `WAYLAND_DISPLAY` alone is enough: a nested compositor or a Wayland session
 * with an XWayland X server sets both `WAYLAND_DISPLAY` and `DISPLAY`, and
 * `wl-paste` reads the more specific one. `XDG_SESSION_TYPE` covers sessions
 * where the socket name was not exported into the terminal's environment.
 */
export function isWayland(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WAYLAND_DISPLAY) || env.XDG_SESSION_TYPE === "wayland";
}

/** Whether there is a graphical session at all (Termux has none). */
export function hasGraphicalSession(env: NodeJS.ProcessEnv): boolean {
  if (env.TERMUX_VERSION) return false;
  return Boolean(env.DISPLAY || env.WAYLAND_DISPLAY);
}

/**
 * Whether Windows interop is usable from here.
 *
 * `WSL_INTEROP` names the socket the interop server listens on, and it is what
 * `powershell.exe` actually needs; its absence means a binary in PATH will fail
 * with ENOENT even though `which` finds it. `WSL_DISTRO_NAME` is the fallback
 * used by editors that start the process without inheriting the socket path
 * (pi started from a Windows IDE, for example).
 */
export function hasWindowsInterop(env: NodeJS.ProcessEnv): boolean {
  return Boolean(env.WSL_INTEROP || env.WSL_DISTRO_NAME);
}

/**
 * Decide the backend order for this machine.
 *
 * The rules, and the reason for each:
 *
 * - **WSL** → Windows bridge first. As above: WSLg's Linux clipboard never has
 *   image data, so trying it first burns a timeout on every screenshot paste.
 *   The Linux tools remain as a fallback for a Linux-owned selection.
 * - **Wayland (non-WSL)** → `wl-paste` first, then `xclip`, then `xsel`. X11
 *   tools under XWayland read a different (and, for a native Wayland app,
 *   stale) selection, so the native protocol wins when it exists.
 * - **X11** → `xclip`, then `xsel`, then `wl-paste`. This machine is the case
 *   that motivated the order: it has `xsel` installed and not `xclip`, and an
 *   X11-era session where `xsel` answers instantly while the X11 native helper
 *   needs Xauth it does not have.
 * - **No display** → the Windows bridge on WSL (it needs no display), native
 *   elsewhere. That is the "ssh into WSL, still want the clipboard" case.
 */
export function planBackends(environment: Environment, kernelVersion?: string): BackendPlan {
  const { platform, env } = environment;
  const wsl = isWsl(platform, env, kernelVersion);

  if (wsl) {
    if (hasWindowsInterop(env)) {
      return {
        wsl: true,
        description: "Windows clipboard (WSL bridge)",
        order: ["windows-bridge", "wl-paste", "xclip", "xsel"],
        history: true,
      };
    }
    // WSL without interop (interop disabled in .wslconfig): only the Linux
    // view exists, and it has no images. Text still works.
    return {
      wsl: true,
      description: "Linux clipboard (WSL, Windows interop unavailable)",
      order: ["wl-paste", "xclip", "xsel"],
      history: false,
    };
  }

  if (platform === "darwin") {
    return {
      wsl: false,
      description: "macOS pasteboard",
      order: ["native"],
      history: false,
    };
  }

  if (platform === "win32") {
    return {
      wsl: false,
      description: "Windows clipboard",
      order: ["native"],
      history: false,
    };
  }

  if (platform === "linux") {
    const order: BackendPlan["order"] = isWayland(env)
      ? ["wl-paste", "xclip", "xsel", "native"]
      : ["xclip", "xsel", "wl-paste", "native"];
    if (!hasGraphicalSession(env)) {
      // No display: the CLI tools cannot work. The native helper is the only
      // thing left, and it returns undefined without DISPLAY anyway, so the
      // read fails with the "no graphical session" message rather than a
      // confusing ENOENT.
      return { wsl: false, description: "Linux clipboard", order: ["native"], history: false };
    }
    return {
      wsl: false,
      description: isWayland(env) ? "Wayland clipboard" : "X11 clipboard",
      order,
      history: false,
    };
  }

  return {
    wsl: false,
    description: `clipboard on ${platform}`,
    order: ["native"],
    history: false,
  };
}

/** The Linux tools worth mentioning in a "nothing is installed" error. */
export function missingToolHint(environment: Environment): string {
  const { env } = environment;
  if (isWayland(env)) {
    return "install wl-clipboard (`wl-paste`) or xclip";
  }
  return "install xclip or xsel";
}

export { WL_CLIPBOARD_TOOLS };
