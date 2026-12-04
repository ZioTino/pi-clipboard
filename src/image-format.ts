/**
 * Image format sniffing and PNG geometry.
 *
 * pi's message content wants a MIME type and its resize path wants to know the
 * pixel size, but clipboards hand over bytes with no metadata. Sniffing the
 * magic number is more reliable than trusting the tool that produced them:
 * `wl-paste --type image/png` will happily return a BMP if a client advertises
 * the type loosely, and Windows hands over a DIB/BMP from `GetImage()` on some
 * paths.
 *
 * Geometry is read from the PNG IHDR, which is fixed-offset and needs no
 * decoder. That is enough for the preview label; anything else (JPEG, GIF) is
 * left to pi's own `Image` component, which decodes dimensions itself.
 */

export interface SniffedImage {
  mimeType: string;
  /** Byte length of a format-specific header we may need to strip. */
  headerBytes?: number;
}

/**
 * Identify an image by its signature.
 *
 * BMP is recognised so it can be routed through pi's `convertToPng` (which
 * accepts `image/bmp`); it is not a format pi can put in a message directly.
 * A bare Windows DIB has no signature to sniff, but no backend here produces
 * one — the Windows daemon re-encodes as PNG in PowerShell — so there is no DIB
 * path to handle.
 */
export function sniffImage(bytes: Uint8Array): SniffedImage | null {
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return { mimeType: "image/png" };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { mimeType: "image/jpeg" };
  }

  // GIF: "GIF87a" / "GIF89a"
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return { mimeType: "image/gif" };
  }

  // WebP: "RIFF" .... "WEBP"
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return { mimeType: "image/webp" };
  }

  // BMP: "BM"
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return { mimeType: "image/bmp" };
  }

  return null;
}

export interface PngSize {
  width: number;
  height: number;
}

/**
 * Read width/height from a PNG's IHDR chunk.
 *
 * Layout: 8-byte signature, 4-byte length, "IHDR", then width and height as
 * big-endian uint32. Returns null for anything that is not a structurally
 * valid PNG header, so the caller can fall back to pi's decoder.
 */
export function readPngSize(bytes: Uint8Array): PngSize | null {
  if (bytes.length < 24) return null;
  const isPng =
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[12] === 0x49 &&
    bytes[13] === 0x48 &&
    bytes[14] === 0x44 &&
    bytes[15] === 0x52;
  if (!isPng) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  if (width === 0 || height === 0) return null;
  return { width, height };
}

/**
 * Normalise whatever the clipboard gave us into something pi will accept.
 *
 * pi supports PNG, JPEG, GIF, and WebP inline (`processImage`); anything else it
 * converts with Photon, which the caller has to do because conversion is async
 * and this module stays synchronous. So the contract is: return a supported
 * type when the bytes already are one, and otherwise return `image/bmp` marked
 * for conversion.
 */
export function normaliseClipboardImage(
  bytes: Uint8Array,
  declaredMimeType?: string,
): { mimeType: string; needsConversion: boolean } | null {
  const sniffed = sniffImage(bytes);
  if (sniffed) {
    const supported = ["image/png", "image/jpeg", "image/gif", "image/webp"];
    return { mimeType: sniffed.mimeType, needsConversion: !supported.includes(sniffed.mimeType) };
  }
  // No signature match. Trust the declared type only if pi can take it as-is;
  // this is the `wl-paste --type image/svg+xml` and `image/x-icon` case, which
  // pi cannot render and which would poison the whole conversation if sent.
  if (declaredMimeType) {
    const base = declaredMimeType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(base)) {
      return { mimeType: base, needsConversion: false };
    }
  }
  return null;
}
