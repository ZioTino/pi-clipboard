/**
 * Which renderer pi is using.
 *
 * pi has two: `regular` draws into the terminal's main screen (with scrollback),
 * `fullscreen` uses the alternate screen. The mode matters to this extension
 * because a picture in a transcript entry cannot be drawn in fullscreen: the
 * alt-screen renderer deletes the Kitty placement every frame and re-places it
 * from its cache without the image data, so the entry shows blank rows where
 * the picture should be (measured with pi 1.10 on WezTerm; the pending preview,
 * whose widget is rebuilt, still draws). The entry therefore falls back to its
 * text caption in fullscreen.
 *
 * There is no extension API for the current renderer mode, so it is read the
 * way pi reads it: `--tui-mode` on the command line wins over `tuiMode` in
 * `settings.json`, and pi's default is `fullscreen`. Project settings override
 * global ones, as they do for pi.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { agentDir } from "./settings.ts";

export interface TuiModeOptions {
  /** Command line, injected in tests. */
  argv?: readonly string[];
  /** pi's user settings file, injected in tests. */
  settingsPath?: string;
  /** The session's working directory, for the project settings file. */
  cwd?: string;
}

/**
 * Whether pi is drawing on the alternate screen.
 *
 * Defaults to `true`, because that is pi's own default: an unreadable settings
 * file must not turn on a picture that the renderer cannot paint.
 */
export function isFullscreenMode(options: TuiModeOptions = {}): boolean {
  const argv = options.argv ?? process.argv;
  const fromFlag = modeFromArgv(argv);
  if (fromFlag !== undefined) return fromFlag !== "regular";

  const cwd = options.cwd ?? process.cwd();
  const globalPath = options.settingsPath ?? join(agentDir(), "settings.json");
  // Project settings are merged over global ones by pi, so the last one that
  // names a valid mode wins.
  const projectPath = join(cwd, ".pi", "settings.json");
  let mode: string | undefined;
  for (const path of [globalPath, projectPath]) {
    const value = readTuiMode(path);
    if (value !== undefined) mode = value;
  }
  return mode !== "regular";
}

/** The last `--tui-mode` value on the command line, if the flag is there. */
export function modeFromArgv(argv: readonly string[]): string | undefined {
  let mode: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--tui-mode") {
      const value = argv[index + 1];
      if (value === "regular" || value === "fullscreen") mode = value;
      index += 1;
    } else if (argument.startsWith("--tui-mode=")) {
      const value = argument.slice("--tui-mode=".length);
      if (value === "regular" || value === "fullscreen") mode = value;
    }
  }
  return mode;
}

/** `tuiMode` from one settings file, if it is a valid value. */
function readTuiMode(path: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const mode = (parsed as Record<string, unknown>).tuiMode;
  return mode === "regular" || mode === "fullscreen" ? mode : undefined;
}
