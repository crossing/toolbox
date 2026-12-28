// `_Transit`: the gateway's staging area, a private R2 bucket. Signed uploads
// land here, and so do copies of Gmail, WhatsApp and FreeAgent files that a
// sandbox asked to download. A staged file is named transit:<id>.
//
// - Every key starts with its owner, and a StagingArea is built for one owner,
//   so an id leaked to another user names nothing.
// - Files last 7 days. The expiry is stored with the file and checked on every
//   read; the bucket's lifecycle rule only reclaims the space, up to a day late.
//   The files of unsent drafts are the exception: they are kept apart, under
//   drafts/, until the draft is gone (draftfiles.ts).
// - A file copied out of a linked account records which one (`origin`), so
//   unlinking the account can delete what was staged from it.

import { FileError, type FileMeta, type SinkBody } from "./types";

export const STAGED_DAYS = 7;
const STAGED_MS = STAGED_DAYS * 24 * 60 * 60 * 1000;

/** The slice of R2Bucket this uses; test/r2fake.ts implements it. */
export type StagingBucket = Pick<R2Bucket, "put" | "get" | "head" | "delete" | "list">;

export interface StagedFile extends FileMeta {
  id: string;
  /** accountOrigin() of the linked account it was copied from; absent for uploads and WhatsApp. */
  origin?: string;
  expiresAt: number;
}

/** How a linked account is written as an origin. */
export function accountOrigin(accountService: string, label: string): string {
  return `${accountService}:${label}`;
}

export function newStagedId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

// The type is sent back as a response header, so anything that is not plainly
// a media type is stored as generic bytes.
const MEDIA_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}(\s*;\s*charset=[a-z0-9_-]{1,40})?$/i;
const safeMediaType = (type: string) => (MEDIA_TYPE.test(type) ? type : "application/octet-stream");

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

export class StagingArea {
  private prefix: string;

  constructor(
    private bucket: StagingBucket,
    owner: string,
    private now: () => number = Date.now,
    /** "drafts" holds the files of unsent drafts (draftfiles.ts), which do not expire by age. */
    private folder: "staged" | "drafts" = "staged",
  ) {
    const name = owner.trim().toLowerCase();
    if (!name) throw new Error("a staging area needs an owner");
    this.prefix = `${folder}/${encodeURIComponent(name)}/`;
  }

  /** Stores exactly `meta.size` bytes, or nothing: a short or long body is refused. */
  async put(
    id: string,
    meta: Pick<FileMeta, "name" | "mimeType" | "size">,
    body: SinkBody,
    origin?: string,
  ): Promise<StagedFile> {
    // R2 caps an object's metadata at 8 KB. Names are percent-encoded because
    // metadata travels as headers.
    let name: string;
    try {
      name = encodeURIComponent(meta.name);
    } catch {
      throw new FileError(400, "the file name is not valid text");
    }
    if (name.length > 4096) throw new FileError(400, "the file name is too long to stage");
    const failed = (why = "") => new FileError(502, `"${meta.name}" could not be staged${why}; nothing was kept`);

    let value: ReadableStream | Uint8Array = body;
    let cause: unknown;
    if (!(body instanceof Uint8Array) && typeof FixedLengthStream === "function") {
      // R2 needs the length up front, and this is how workerd states it.
      const fixed = new FixedLengthStream(meta.size);
      void body.pipeTo(fixed.writable).catch((err: unknown) => {
        cause = err;
      });
      value = fixed.readable;
    }
    const key = this.prefix + id;
    let stored: R2Object;
    try {
      stored = await this.bucket.put(key, value, {
        customMetadata: {
          name,
          type: safeMediaType(meta.mimeType),
          expires: String(this.folder === "drafts" ? Number.MAX_SAFE_INTEGER : this.now() + STAGED_MS),
          ...(origin !== undefined && { origin: encodeURIComponent(origin) }),
        },
      });
    } catch (err) {
      // A source that cut its own stream (a cap) has the better explanation.
      if (cause instanceof FileError) throw cause;
      if (err instanceof FileError) throw err;
      throw failed();
    }
    if (stored.size !== meta.size) {
      await this.bucket.delete(key);
      throw failed(`: got ${stored.size} bytes, expected ${meta.size}`);
    }
    return describe(id, stored);
  }

  async stat(id: string): Promise<StagedFile> {
    return this.live(id, await this.bucket.head(this.prefix + id));
  }

  async open(id: string): Promise<{ file: StagedFile; body: ReadableStream<Uint8Array> }> {
    const object = await this.bucket.get(this.prefix + id);
    try {
      return { file: await this.live(id, object), body: object!.body };
    } catch (err) {
      await object?.body.cancel().catch(() => {});
      throw err;
    }
  }

  async delete(id: string): Promise<void> {
    await this.bucket.delete(this.prefix + id);
  }

  /** Deletes everything staged from one linked account; returns how many files. */
  async deleteFrom(origin: string): Promise<number> {
    const wanted = encodeURIComponent(origin);
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page: R2Objects = await this.bucket.list({ prefix: this.prefix, include: ["customMetadata"], ...(cursor && { cursor }) });
      for (const object of page.objects) if (object.customMetadata?.origin === wanted) keys.push(object.key);
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    // R2 deletes at most 1000 keys per call.
    for (let i = 0; i < keys.length; i += 1000) await this.bucket.delete(keys.slice(i, i + 1000));
    return keys.length;
  }

  /** Ids of the files stored before `time`. */
  async idsBefore(time: number): Promise<string[]> {
    const ids: string[] = [];
    let cursor: string | undefined;
    do {
      const page: R2Objects = await this.bucket.list({ prefix: this.prefix, ...(cursor && { cursor }) });
      for (const object of page.objects) if (object.uploaded.getTime() < time) ids.push(object.key.slice(this.prefix.length));
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return ids;
  }

  private async live(id: string, object: R2Object | null): Promise<StagedFile> {
    if (object) {
      const file = describe(id, object);
      if (file.expiresAt > this.now()) return file;
      await this.bucket.delete(this.prefix + id).catch(() => {});
    }
    throw new FileError(
      404,
      `nothing is staged as transit:${id}. It was never uploaded, has been filed, or passed its ${STAGED_DAYS} days`,
    );
  }
}

function describe(id: string, object: R2Object): StagedFile {
  const { name, type, expires, origin } = object.customMetadata ?? {};
  return {
    id,
    name: name ? decodeURIComponent(name) : id,
    mimeType: type ?? "application/octet-stream",
    size: object.size,
    ...(object.checksums.md5 && { md5: hex(object.checksums.md5) }),
    ...(origin !== undefined && { origin: decodeURIComponent(origin) }),
    // No readable expiry counts as expired.
    expiresAt: Number(expires) || 0,
  };
}
