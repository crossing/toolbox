import { describe, expect, it } from "vitest";
import {
  base64ByteLength,
  base64UrlToBytes,
  bytesToBase64,
  deriveReplySubject,
  normalizeBase64,
  sanitizeHeaderValue,
  toBase64Url,
} from "../src/mime";
import { attachExportFor, bytesToText, exportedFilename, exportMimeFor } from "../src/drive";

describe("sanitizeHeaderValue", () => {
  it("strips CR/LF so crafted text cannot add a header", () => {
    expect(sanitizeHeaderValue("hello\r\nBcc: attacker@evil.example\u0000")).toBe("hello Bcc: attacker@evil.example");
  });
});

describe("deriveReplySubject", () => {
  it("prefixes once and never twice", () => {
    expect(deriveReplySubject("Quarterly report")).toBe("Re: Quarterly report");
    expect(deriveReplySubject("Re: Quarterly report")).toBe("Re: Quarterly report");
    expect(deriveReplySubject("RE: Quarterly report")).toBe("RE: Quarterly report");
    expect(deriveReplySubject("re:Quarterly report")).toBe("re:Quarterly report");
  });

  it("leaves a foreign-language prefix alone rather than breaking the match", () => {
    expect(deriveReplySubject("AW: Bericht")).toBe("Re: AW: Bericht");
  });
});

describe("base64 handling", () => {
  it("normalizes url-alphabet, unpadded and whitespace-laden input", () => {
    expect(normalizeBase64("aGVsbG8=")).toBe("aGVsbG8=");
    expect(normalizeBase64("aGVsbG8")).toBe("aGVsbG8=");
    expect(normalizeBase64("aGVs\nbG8=")).toBe("aGVsbG8=");
    expect(normalizeBase64("q-_w")).toBe("q+/w");
  });

  it("rejects input that is not base64 at all", () => {
    expect(() => normalizeBase64("not base64!")).toThrow();
    expect(() => normalizeBase64("")).toThrow();
    expect(() => normalizeBase64("aGVsbG8=extra")).toThrow();
  });

  it("reports decoded length without decoding", () => {
    expect(base64ByteLength("aGVsbG8=")).toBe(5);
    expect(base64ByteLength(normalizeBase64(bytesToBase64(new Uint8Array(1000))))).toBe(1000);
  });

  it("encodes a payload larger than the argument-stack limit", () => {
    // The reason bytesToBase64 chunks: fromCharCode(...bytes) dies around here.
    const big = new Uint8Array(300_000).fill(65);
    const encoded = bytesToBase64(big);
    expect(base64ByteLength(encoded)).toBe(300_000);
  });

  it("decodes either alphabet, padded or not, across slice boundaries", () => {
    expect([...base64UrlToBytes("-_8")]).toEqual([0xfb, 0xff]);
    expect([...base64UrlToBytes("+/8=\n")]).toEqual([0xfb, 0xff]);
    const big = Uint8Array.from({ length: 200_001 }, (_, i) => i % 251);
    expect(base64UrlToBytes(toBase64Url(big))).toEqual(big);
    expect(toBase64Url("héllo → wörld?")).not.toMatch(/[+/=]/);
  });
});

describe("attachExportFor", () => {
  it("exports native documents as something a recipient can open", () => {
    expect(attachExportFor("application/vnd.google-apps.document")).toEqual({
      mimeType: "application/pdf",
      extension: "pdf",
    });
    expect(attachExportFor("application/vnd.google-apps.spreadsheet")?.extension).toBe("xlsx");
    expect(attachExportFor("application/pdf")).toBeUndefined();
  });

  it("adds the export extension only when the name lacks it", () => {
    expect(exportedFilename("Report", "application/pdf")).toBe("Report.pdf");
    expect(exportedFilename("Report.pdf", "application/pdf")).toBe("Report.pdf");
    expect(exportedFilename("Report.PDF", "application/pdf")).toBe("Report.PDF");
  });
});

describe("drive helpers", () => {
  it("maps Google-native mimetypes to text exports", () => {
    expect(exportMimeFor("application/vnd.google-apps.document")).toBe("text/plain");
    expect(exportMimeFor("application/vnd.google-apps.spreadsheet")).toBe("text/csv");
    expect(exportMimeFor("application/pdf")).toBeUndefined();
  });

  it("decodes utf-8 content and falls back to base64", () => {
    expect(bytesToText(new TextEncoder().encode("plain text").buffer as ArrayBuffer)).toEqual({ text: "plain text" });
    const binary = new Uint8Array([0xff, 0xfe, 0x00, 0x80]).buffer as ArrayBuffer;
    const result = bytesToText(binary);
    expect(result).toHaveProperty("base64");
  });
});
