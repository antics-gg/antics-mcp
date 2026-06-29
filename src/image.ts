/**
 * Turn an agent-supplied image string into raw bytes + a content-type for upload. Accepts a
 * base64 string or a base64 data: URI (data:<type>;base64,…). The content-type is taken from
 * the bytes' magic signature (authoritative — a wrong declared MIME can't smuggle a type past
 * the core, which sniffs too), so the declared data: MIME is ignored. Throws on a non-base64
 * data: URI or bytes that aren't a PNG/JPEG/WebP, giving the agent a clear failure before any
 * network call.
 */

/** PNG/JPEG/WebP by magic bytes; null if it's none of them. Mirrors the core's isAllowedImage. */
function sniffImage(buf: Buffer): string | null {
  if (buf.length >= 4 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (buf.length >= 12 && buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP")
    return "image/webp";
  return null;
}

const DATA_URI_BASE64 = /^data:[^,]*;base64,(.*)$/s;

export function parseImageData(input: string): { bytes: Buffer; contentType: string } {
  const trimmed = input.trim();
  const m = DATA_URI_BASE64.exec(trimmed);
  if (!m && trimmed.startsWith("data:")) {
    throw new Error("imageData data: URIs must be base64-encoded (data:<type>;base64,…).");
  }
  const bytes = Buffer.from(m ? (m[1] ?? "") : trimmed, "base64");
  const contentType = sniffImage(bytes);
  if (!contentType) {
    throw new Error("imageData is not a recognized PNG, JPEG, or WebP image.");
  }
  return { bytes, contentType };
}
