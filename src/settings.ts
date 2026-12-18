/**
 * Settings, stored in pi's user settings file under a single namespace.
 *
 * Reading pi's own settings object is not exposed to extensions, so this keeps
 * its own file at `<agent-dir>/pi-clipboard.json`. One file, one namespace, no
 * merging into pi's settings: an extension that writes into another tool's
 * config is a support burden, and `pi config` cannot validate unknown keys.
 *
 * Reads happen per paste, not once at startup, because the point of a setting
 * is that changing it takes effect. The file is tiny and read from the page
 * cache after the first paste.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export interface ClipboardSettings {
  /**
   * Paste images as attachments instead of inserting a temporary file path.
   *
   * pi's built-in behaviour is to write the image to `$TMPDIR` and insert the
   * *path* (`handleClipboardPaste`, interactive-mode.js:2700), which makes the
   * model read the file back. Attaching the bytes directly is better for every
   * model that accepts images, but it is a behaviour change, so it is a
   * setting.
   */
  attachImages: boolean;
  /**
   * Attach an image when the clipboard holds its path as text.
   *
   * Some viewers copy the file path instead of the pixels (COSMIC's image
   * viewer uses `Ctrl+Shift+C` for the path), so pressing paste on a picture
   * would insert a path into the prompt. With this on, a single absolute path
   * to an image file becomes an attachment, exactly as if the image had been
   * copied. Only one line that names an existing image file qualifies; every
   * other text still pastes as text. Ignored when `attachImages` is false,
   * because then a path is what the user asked for.
   */
  attachImagePaths: boolean;
  /**
   * Show a preview of a pasted image in the transcript after submitting.
   *
   * The attachment itself is invisible in the user message — pi renders the
   * text of a user message and not its images — so without this the user gets
   * no confirmation that the image was attached at all.
   */
  preview: boolean;
  /**
   * Controls for editing the inline preview.
   *
   * `false` is the escape hatch for terminals where the graphics protocol
   * interacts badly with the transcript (a known Kitty/Yazi class of bug): the
   * attachment still happens, only the picture is hidden.
   */
  inlinePreview: boolean;
  /**
   * Open the Windows clipboard history picker on a keybinding.
   *
   * Only meaningful on WSL; the command reports that on other platforms rather
   * than silently doing nothing.
   */
  history: boolean;
  /** Claim ctrl+v from pi's own paste action. */
  claimPasteKey: boolean;
  /**
   * How wide a pasted picture is drawn, in terminal cells.
   *
   * Applies to the pending preview and to the transcript entry. Smaller than
   * pi's default `imageWidthCells` on purpose: these rows sit right under the
   * user's message, where a large picture pushes the reply away. Clamped to
   * 8–120.
   */
  imageCells: number;
  /**
   * Put an edge around the pasted-image preview and transcript entry.
   *
   * The shape and colour follow pi-tidy's `style` and
   * `messageBorderColors.user` from pi's `settings.json`; without pi-tidy (or
   * with it disabled) the fallback is a rail in the theme's `border` colour.
   * `false` restores the plain chrome-free preview.
   */
  frameImages: boolean;
  /**
   * Re-publish WSL clipboard changes so the Windows clipboard history records
   * them.
   *
   * WSLg relays a copy from Linux to Windows with the
   * `CanIncludeInClipboardHistory` format set to 0 — Windows' own "keep this
   * out of Win+V" flag — so nothing copied inside WSL normally reaches the
   * history. Measured: `xsel --clipboard --input` produces
   * `UnicodeText|CanIncludeInClipboardHistory|CanUploadToCloudClipboard` with
   * the flag reading `00000000`, and the entry never appears; the same text
   * written by a Windows process (`Set-Clipboard`) has no flag format and is
   * recorded. A resident Windows host re-publishing the same content fixes
   * that, which is what makes ctrl+x copies in pi show up in Win+V.
   *
   * On by default because the symptom it fixes — "copied something, it never
   * shows up in the history" — looks like a bug in the clipboard manager.
   * Turning it off is for the security-conscious: re-publishing makes a copy
   * *the user made in WSL* visible to the history, which is what a Windows copy
   * of the same text would do anyway, but a strict reading of "nothing leaves
   * this machine's Linux side" would want the flag at 0.
   */
  mirrorClipboard: boolean;
}

const DEFAULTS: ClipboardSettings = {
  attachImages: true,
  attachImagePaths: true,
  preview: true,
  inlinePreview: true,
  history: true,
  claimPasteKey: true,
  imageCells: 28,
  frameImages: true,
  mirrorClipboard: true,
};

export function agentDir(): string {
  return process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
}

export function settingsPath(): string {
  return join(agentDir(), "pi-clipboard.json");
}

/**
 * Read the settings, layered over the defaults.
 *
 * A missing or malformed file yields the defaults rather than an error: this is
 * read on the paste path, and a paste must not fail because a JSON file has a
 * trailing comma. Unknown keys are ignored, which also makes an older pi
 * tolerate a newer file.
 */
export function loadSettings(path = settingsPath()): ClipboardSettings {
  let parsed: unknown;
  try {
    if (!existsSync(path)) return { ...DEFAULTS };
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { ...DEFAULTS };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { ...DEFAULTS };
  const record = parsed as Record<string, unknown>;
  const merged: ClipboardSettings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS) as Array<keyof ClipboardSettings>) {
    if (key === "imageCells") continue;
    const value = record[key];
    if (typeof value === "boolean") merged[key] = value;
  }
  if (typeof record.imageCells === "number" && Number.isFinite(record.imageCells)) {
    merged.imageCells = Math.min(120, Math.max(8, Math.round(record.imageCells)));
  }
  return merged;
}

/** Write the settings atomically, so a crash mid-write cannot leave invalid JSON. */
export function saveSettings(settings: ClipboardSettings, path = settingsPath()): void {
  const directory = dirname(path);
  if (!existsSync(directory)) mkdirSync(directory, { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
  renameSync(temporary, path);
}

/** Flip one boolean setting and persist the result. */
export function updateSetting<K extends keyof ClipboardSettings>(
  key: K,
  value: ClipboardSettings[K],
  path = settingsPath(),
): ClipboardSettings {
  const next = { ...loadSettings(path), [key]: value };
  saveSettings(next, path);
  return next;
}

export { DEFAULTS as DEFAULT_SETTINGS };
