/**
 * The Windows side of the clipboard, as a `ClipboardReadOptions.windows`
 * provider.
 *
 * The daemon speaks a generic line protocol (see `daemon.ts`); this module is
 * the only place that knows what the individual responses mean. Keeping the two
 * apart is what lets the backend tests run without PowerShell: a test passes a
 * fake `{ paste, history, historyPick }` and exercises the routing in
 * `clipboard.ts`, while `daemon.ts` is tested against the protocol alone.
 */

import { type ClipboardDaemon, getClipboardDaemon } from "./daemon.ts";
import type { ClipboardPayload, HistoryEntry } from "./types.ts";
import { sniffImage } from "./image-format.ts";

export interface WindowsBridgeOptions {
  /** Injected in tests. */
  daemon?: ClipboardDaemon;
  scriptPath?: string;
}

export interface WindowsBridge {
  paste(): Promise<ClipboardPayload | null>;
  history(): Promise<HistoryEntry[]>;
  historyPick(index: number): Promise<ClipboardPayload | null>;
  /**
   * Turn the clipboard-history watcher on or off in the resident host.
   *
   * Resolves to whether the host accepted it. A host that predates the command
   * answers `ERR unknown command: MIRROR`, which is reported rather than
   * thrown: the setting is a convenience and must not break a paste.
   */
  setMirror(enabled: boolean): Promise<boolean>;
  /** Start the process ahead of the first paste. Never throws. */
  warm(): Promise<void>;
  /** Which host answered, for `/clipboard-doctor`. Null before the first start. */
  host(): "compiled" | "powershell" | null;
  dispose(): void;
}

/**
 * Parse the `PASTE` response.
 *
 * The shape is `image <base64 png>` | `files <paths>` | `text <content>` |
 * `""` (NONE). The kind prefix is split on the first space only, because text
 * is arbitrary and can itself start with "image ".
 */
export function parsePasteResponse(response: string): ClipboardPayload | null {
  if (!response) return null;
  const space = response.indexOf(" ");
  if (space < 0) return null;
  const kind = response.slice(0, space);
  const body = response.slice(space + 1);

  if (kind === "image") {
    if (!body) return null;
    const bytes = Buffer.from(body, "base64");
    if (bytes.length === 0) return null;
    if (!sniffImage(bytes)) return null;
    return {
      kind: "image",
      image: { bytes: new Uint8Array(bytes), mimeType: "image/png", source: "windows-bridge" },
    };
  }
  if (kind === "files") {
    const paths = body
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    return paths.length > 0 ? { kind: "files", paths } : null;
  }
  if (kind === "text") {
    return body.length > 0 ? { kind: "text", text: body } : null;
  }
  return null;
}

/**
 * Parse the `HISTORY` response, a JSON array of `{kind, preview}`.
 *
 * Defensive against a malformed entry: a history containing one unreadable item
 * must not hide the other nineteen, so entries are skipped rather than
 * rejected wholesale. The `index` assigned to each entry is its position in the
 * *array the daemon sent*, not its position in the filtered result — the picker
 * sends that number back to `HISTORYPICK`, and a renumbering here would pick a
 * different entry than the one the user saw.
 */
export function parseHistoryResponse(response: string): HistoryEntry[] {
  if (!response) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(response);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const entries: HistoryEntry[] = [];
  for (let index = 0; index < parsed.length; index += 1) {
    const raw = parsed[index] as Record<string, unknown> | null;
    if (!raw || typeof raw !== "object") continue;
    const kind = raw.kind === "image" || raw.kind === "text" ? raw.kind : "other";
    const preview = typeof raw.preview === "string" ? raw.preview : "";
    entries.push({ index, kind, preview });
  }
  return entries;
}

export function createWindowsBridge(options: WindowsBridgeOptions = {}): WindowsBridge {
  const daemon = options.daemon ?? getClipboardDaemon(options.scriptPath);

  return {
    async paste() {
      const response = await daemon.request("PASTE");
      return parsePasteResponse(response);
    },

    async history() {
      const response = await daemon.request("HISTORY");
      return parseHistoryResponse(response);
    },

    async historyPick(index: number) {
      if (!Number.isInteger(index) || index < 0) return null;
      const response = await daemon.request(`HISTORYPICK ${index}`);
      const payload = parsePasteResponse(response);
      if (payload?.kind === "image") {
        return {
          kind: "image",
          image: { ...payload.image, source: "windows-history" },
        };
      }
      return payload;
    },

    async setMirror(enabled: boolean) {
      try {
        const response = await daemon.request(`MIRROR ${enabled ? "ON" : "OFF"}`);
        // The host answers `OK <b64>` with `on`/`off`, which `request`
        // decodes for every command.
        return response === "on" || response === "off";
      } catch {
        return false;
      }
    },

    async warm() {
      // The first paste should not pay the 1.5 s process start. This is
      // fire-and-forget: a failure here is retried by the paste that needs it,
      // and a session must never fail to start because Windows interop is slow.
      try {
        await daemon.start();
      } catch {
        // Deliberately swallowed; the paste path reports the real error.
      }
    },

    host() {
      return (daemon as { host?: "compiled" | "powershell" | null }).host ?? null;
    },

    dispose() {
      daemon.dispose();
    },
  };
}
