/**
 * Progress feedback for a paste.
 *
 * A paste is not instant: on WSL the first one pays a 1.5–6 s PowerShell
 * startup, and a cold `wl-paste` on a busy compositor can take a second. During
 * that window a keypress with no visible effect reads as "the key is broken",
 * and the user's reflex is to press it again — which the paste mutex already
 * guards against, but silently. So the paste reports what it is doing.
 *
 * ## Why the progress is real, not a canned spinner
 *
 * The read has well-defined phases and each is entered from code that knows it
 * is starting. A spinner that lies ("Reading clipboard…" while nothing has been
 * attempted) is worse than none once it hangs, because it tells the user to keep
 * waiting when the correct action is to fix their interop. {@link PasteProgress}
 * is a mutable snapshot the read path writes as it advances; the widget renders
 * that snapshot.
 */

import { getCapabilities } from "@earendil-works/pi-tui";
import type { Component, TUI } from "@earendil-works/pi-tui";

import type { RendererTheme } from "./preview.ts";

/** Which stage a paste has reached. */
export type PasteStage =
  | "starting"
  | "windows"
  | "wayland"
  | "xclip"
  | "xsel"
  | "native"
  | "converting"
  | "done"
  | "failed";

const STAGE_MESSAGES: Record<PasteStage, string> = {
  starting: "Reading the clipboard…",
  windows: "Reading the Windows clipboard…",
  wayland: "Reading the Wayland clipboard…",
  xclip: "Reading the X11 clipboard…",
  xsel: "Reading the X11 clipboard…",
  native: "Reading the clipboard…",
  converting: "Converting the image…",
  done: "Pasted",
  failed: "Clipboard read failed",
};

/**
 * The remedy shown once a read outlives its budget.
 *
 * Escalating to a specific cause rather than a longer spinner is the point: by
 * the time this appears, the phase line above has already told the user which
 * backend is stuck, and these are the only three causes seen in practice.
 */
const SLOW_HINT = "still waiting — a hung clipboard owner, a cold Windows interop start, or a WSL session with interop disabled";

export class PasteProgress {
  private readonly startedAt = Date.now();
  private readonly slowdownAfterMs: number;
  private stage: PasteStage = "starting";
  private detail: string | undefined;
  private finished = false;

  constructor(slowdownAfterMs = 2500) {
    this.slowdownAfterMs = slowdownAfterMs;
  }

  /** Record that a phase started. Ignored once the paste finished. */
  enter(stage: PasteStage, detail?: string): void {
    if (this.finished) return;
    this.stage = stage;
    this.detail = detail;
  }

  /** Mark the paste finished so a late `enter` cannot resurrect the widget. */
  finish(): void {
    this.finished = true;
  }

  get elapsedMs(): number {
    return Date.now() - this.startedAt;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  get currentStage(): PasteStage {
    return this.stage;
  }

  /** The line to show. */
  message(): string {
    const elapsed = formatElapsed(this.elapsedMs);
    const base = STAGE_MESSAGES[this.stage];
    if (this.stage === "failed" || this.stage === "done") return base;
    const detail = this.detail ? ` ${this.detail}` : "";
    if (this.elapsedMs >= this.slowdownAfterMs) {
      return `${base}${detail} (${elapsed} — ${SLOW_HINT})`;
    }
    return `${base}${detail} (${elapsed})`;
  }
}

/** Compact duration: 0.3s, 4.2s, 1m 05s. */
export function formatElapsed(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const TICK_MS = 80;

/**
 * The widget that shows a paste in flight.
 *
 * The factory receives pi's `TUI`, whose `requestRender()` is the only way to
 * ask for a repaint — without it the spinner would only move when something
 * else happened to render, which during a clipboard read is nothing at all. The
 * timer is `unref`'d so a forgotten spinner can never hold the process open,
 * and `dispose()` clears it, which pi calls when it replaces or removes the
 * widget.
 */
export function createPasteProgressWidget(
  tui: TUI,
  progress: PasteProgress,
  theme: RendererTheme,
): Component & { dispose(): void } {
  let frame = 0;
  let disposed = false;

  const tick = setInterval(() => {
    if (disposed) return;
    frame = (frame + 1) % SPINNER.length;
    tui.requestRender();
  }, TICK_MS);
  tick.unref?.();

  return {
    render(width: number): string[] {
      if (progress.isFinished) return [];
      const glyph = SPINNER[frame] ?? SPINNER[0] ?? "";
      const message = progress.message();
      // The elapsed time is at the end of the line, so a naive clip removes
      // exactly the part that tells the user whether time is passing — measured
      // on an 80-column terminal, where `Reading the Windows clipboard… (0.0`
      // was all that survived. So: one line, but reserve room for the clock by
      // trimming the middle of the stage text rather than the tail.
      const available = Math.max(8, width - 2);
      const line = truncateMiddle(message, available);
      return [`${theme.fg("accent", glyph)} ${theme.fg("dim", line)}`];
    },
    invalidate(): void {
      // Nothing cached.
    },
    dispose(): void {
      disposed = true;
      clearInterval(tick);
    },
  };
}

/** Whether the terminal can draw inline images. */
export function terminalSupportsImages(): boolean {
  try {
    return Boolean(getCapabilities().images);
  } catch {
    return false;
  }
}

/**
 * Trim a one-line message to `width`, keeping the stage name and the clock.
 *
 * Both ends carry information the middle does not: the stage says what is being
 * waited on, the clock says whether time is passing. The slow hint in the
 * middle is the right thing to lose, and it is also the longest part, so the
 * clock is extracted by pattern rather than assumed to sit in the last N
 * characters — a fixed tail kept the hint's prose and dropped the time
 * (measured: width 20 gave `Reading…board owner)`).
 *
 * Degradation, narrowest first: full message → stage + trimmed hint → stage +
 * clock → clock alone.
 */
export function truncateMiddle(text: string, width: number): string {
  if (text.length <= width) return text;

  const clockMatch = /\((\d+(?:\.\d+)?s)[^)]*\)\s*$/.exec(text);
  if (clockMatch) {
    const clock = `(${clockMatch[1]})`;
    if (clock.length >= width) return clock.slice(-width);
    // `…` costs one column and keeps the join readable.
    const headRoom = width - clock.length - 1;
    if (headRoom <= 1) return clock;
    return `${text.slice(0, headRoom)}…${clock}`;
  }

  if (width <= 3) return text.slice(0, width);
  const head = width - 13;
  if (head <= 0) return text.slice(-width);
  return `${text.slice(0, head)}…${text.slice(-12)}`;
}
