// An in-memory R2 bucket, holding to the parts of the real one that staging
// relies on: a put is all or nothing, metadata must survive as headers, md5 is
// computed on write, and list is paged and leaves metadata out unless asked.

import { createHash } from "node:crypto";
import type { StagingBucket } from "../src/files/staging";

interface Stored {
  bytes: Uint8Array;
  uploaded: Date;
  customMetadata: Record<string, string>;
}

const PAGE = 2;

export function fakeBucket() {
  const objects = new Map<string, Stored>();
  const clock = { now: () => Date.now() };
  const view = (key: string, { bytes, uploaded, customMetadata }: Stored, withMetadata = true) => ({
    key,
    uploaded,
    size: bytes.byteLength,
    ...(withMetadata && { customMetadata }),
    checksums: { md5: new Uint8Array(createHash("md5").update(bytes).digest()).buffer },
  });
  const bucket = {
    async put(key: string, value: ReadableStream | Uint8Array, options?: { customMetadata?: Record<string, string> }) {
      const customMetadata = options?.customMetadata ?? {};
      for (const text of Object.values(customMetadata)) {
        if (!/^[\x20-\x7e]*$/.test(text)) throw new Error("metadata is not header-safe");
      }
      const stored = { bytes: new Uint8Array(await new Response(value as BodyInit).arrayBuffer()), uploaded: new Date(clock.now()), customMetadata };
      objects.set(key, stored);
      return view(key, stored);
    },
    async head(key: string) {
      const stored = objects.get(key);
      return stored ? view(key, stored) : null;
    },
    async get(key: string) {
      const stored = objects.get(key);
      return stored ? { ...view(key, stored), body: new Response(stored.bytes as BodyInit).body! } : null;
    },
    async delete(keys: string | string[]) {
      for (const key of [keys].flat()) objects.delete(key);
    },
    async list(options: { prefix?: string; cursor?: string; include?: string[] } = {}) {
      const keys = [...objects.keys()].filter((key) => key.startsWith(options.prefix ?? "")).sort();
      const start = Number(options.cursor ?? 0);
      const end = start + PAGE;
      return {
        objects: keys.slice(start, end).map((key) => view(key, objects.get(key)!, options.include?.includes("customMetadata"))),
        truncated: end < keys.length,
        ...(end < keys.length && { cursor: String(end) }),
      };
    },
  };
  return { bucket: bucket as unknown as StagingBucket & R2Bucket, objects, clock };
}
