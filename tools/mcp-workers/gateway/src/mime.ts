// Helpers for the file and mail tools: base64 in its two alphabets, and header
// text. All pure.
//
// Header values are attacker-influenced. A draft's subject is routinely
// assembled from an email the agent just read, and a bare "\r\nBcc: ..." in it
// must not become a header, so header text is stripped of CR/LF.

/** Mirrors WHATSAPP_SEND_BYTE_CAP (whatsapp_send_file), for callers pasting bytes inline. */
export const INLINE_ATTACHMENT_BYTE_CAP = 5 * 1024 * 1024;

/** Bounds worst-case Worker memory for one draft. */
export const MAX_ATTACHMENTS = 10;

export function toBase64Url(input: string | Uint8Array): string {
  const bytes = typeof input === "string" ? new TextEncoder().encode(input) : input;
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * Chunked so a large attachment cannot overflow the argument stack the way
 * `String.fromCharCode(...bytes)` does somewhere north of 100 kB.
 */
export function bytesToBase64(input: ArrayBuffer | Uint8Array): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const CHUNK = 0x8000;
  let bin = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK) as unknown as number[]);
  }
  return btoa(bin);
}

/**
 * Accepts what a model is likely to send — standard or URL alphabet, with or
 * without padding and stray newlines — and returns canonical base64. Throws on
 * anything that is not base64 at all, so a mistyped argument fails here rather
 * than arriving at the recipient as a corrupt attachment.
 */
export function normalizeBase64(input: string): string {
  const cleaned = input.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (cleaned === "" || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)) {
    throw new Error("attachment data is not valid base64");
  }
  const unpadded = cleaned.replace(/=+$/, "");
  if (unpadded.length % 4 === 1) throw new Error("attachment data is not valid base64");
  return unpadded + "=".repeat((4 - (unpadded.length % 4)) % 4);
}

/** Decoded size of canonical base64, without decoding it. */
export function base64ByteLength(base64: string): number {
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  return (base64.length / 4) * 3 - padding;
}

/**
 * base64url (or plain base64, padded or not) to bytes. Decoded in slices, so
 * a 25 MB attachment costs its bytes plus one slice on top of the input,
 * rather than three more full-length strings (two replace() passes, the
 * padded copy, atob's binary string) — the difference between fitting in an
 * isolate's 128 MB and not.
 */
export function base64UrlToBytes(input: string): Uint8Array {
  // Wrapped MIME bodies carry newlines; slicing needs them gone. The test
  // scans without copying, so unwrapped input (the common case) is untouched.
  const data = /\s/.test(input) ? input.replace(/\s+/g, "") : input;
  let length = data.length;
  while (length > 0 && data.charCodeAt(length - 1) === 61 /* = */) length--;
  const out = new Uint8Array(Math.floor((length * 3) / 4));
  const SLICE = 1 << 16; // a multiple of 4, so every slice but the last decodes whole
  let offset = 0;
  for (let start = 0; start < length; start += SLICE) {
    let piece = data.slice(start, Math.min(start + SLICE, length)).replace(/-/g, "+").replace(/_/g, "/");
    if (piece.length % 4 !== 0) piece += "=".repeat(4 - (piece.length % 4));
    const bin = atob(piece);
    for (let i = 0; i < bin.length; i++) out[offset++] = bin.charCodeAt(i);
  }
  return offset === out.length ? out : out.subarray(0, offset);
}

/** No CR, LF or NUL may reach a header value. See the injection note above. */
export function sanitizeHeaderValue(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\r\n\u0000]/g, " ").replace(/\s+/g, " ").trim();
}

/**
 * Gmail threads a reply only when the Subject matches the parent's, so the
 * default is derived rather than left to the caller. An existing reply prefix
 * is not doubled; prefixes in other languages ("AW:", "SV:") are left alone,
 * because rewriting them is how a subject stops matching its thread.
 */
export function deriveReplySubject(parentSubject: string): string {
  const trimmed = parentSubject.trim();
  return /^re\s*:/i.test(trimmed) ? trimmed : `Re: ${trimmed}`;
}

export interface OutgoingAttachment {
  filename: string;
  mimeType: string;
  /** Canonical base64 — run it through normalizeBase64 first. */
  base64: string;
}
