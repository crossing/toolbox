// Sources: where a file ref's bytes come from. Each one answers stat() from
// metadata alone wherever its API allows, so caps are enforced before a byte
// moves, and open() streams wherever its API allows:
//
//   drive  buffered: Google's MCP server sends a file whole. Google-native
//          files have no bytes, so they are exported — Docs/Slides/Drawings to
//          PDF, Sheets to xlsx, the same mapping as gmail_attach_drive_file —
//          and an export's size is only known by doing it, so stat() runs the
//          export and keeps it for open().
//   gmail  streamed from staging, where the attachment arrives by mail
//          (mailfetch.ts); stat() is what waits for it.
//   wa     streamed through the bridge's openMedia; a bridge deployed before
//          openMedia existed is detected by the RPC's own refusal and falls
//          back to downloadMedia and its inline caps.
//   freeagent:attachment
//          streamed. stat() reads the attachment's metadata; open() reads it
//          again for a fresh presigned content_src (they live ~30 s) and
//          streams it inside FreeAgentClient.openAttachment, so the URL never
//          leaves the client. The stream is cut at the sink's cap.
//   transit  streamed from the staging bucket.

import type { FreeAgentClient } from "../freeagentapi";
import { attachExportFor, exportedFilename } from "../drive";
import type { GmailMcp } from "../gmailmcp";
import { DriveNotFoundError, type DriveMcp } from "../drivemcp";
import { base64UrlToBytes } from "../mime";
import type { WhatsAppBridgeApi } from "@toolbox/mcp-shared";
import { formatRef } from "./refs";
import type { StagingArea } from "./staging";
import { enforceCap, FileError, FILE_CAPS, type FileCap, type FileMeta, type OpenedFile, type Source, type SourceRef } from "./types";

/** Everything sources and sinks resolve through; built per tool call from the gateway context. */
export interface FileContext {
  drive(account?: string): Promise<DriveMcp>;
  gmail(account?: string): Promise<GmailMcp>;
  whatsapp(): Promise<WhatsAppBridgeApi>;
  freeagent(): Promise<FreeAgentClient>;
  /** The user's staging area. */
  staging(): StagingArea;
  /** The linked account a service resolves to, as staging.ts accountOrigin writes it. */
  origin(service: "drive" | "gmail" | "freeagent", account?: string): Promise<string>;
}

/**
 * A FileContext for a tool that was handed only some resolvers (the
 * deprecated pair tools): anything else fails with a plain message rather
 * than reaching a service the tool was never meant to touch.
 */
export function partialFileContext(parts: Partial<FileContext>): FileContext {
  const missing = (what: string) => () => Promise.reject(new FileError(501, `${what} is not available to this tool; use file_transfer`));
  return {
    drive: parts.drive ?? missing("Drive"),
    gmail: parts.gmail ?? missing("Gmail"),
    whatsapp: parts.whatsapp ?? missing("WhatsApp"),
    freeagent: parts.freeagent ?? missing("FreeAgent"),
    staging:
      parts.staging ??
      (() => {
        throw new FileError(501, "_Transit is not available to this tool; use file_transfer");
      }),
    origin: parts.origin ?? missing("_Transit"),
  };
}

/** Per-source extras; ignored by sources they do not apply to. */
export interface SourceOptions {
  /** Drive: export format for a Google-native file, instead of the PDF/xlsx default. */
  exportMimeType?: string;
  /**
   * The sink's cap, for a source that has to buffer bytes just to learn their
   * size (a Drive export).
   */
  cap?: FileCap;
}

/**
 * A bridge call that threw: only its message survives the RPC hop. A
 * FileError is already a finished answer and passes through as-is.
 */
export function bridgeFailure(err: unknown): unknown {
  if (err instanceof FileError || !(err instanceof Error)) return err;
  return new FileError(502, `the WhatsApp bridge failed: ${err.message}`);
}

/** One chunk, one stream: for bytes a source already had to hold. */
export function bytesStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (bytes.byteLength > 0) controller.enqueue(bytes);
      controller.close();
    },
  });
}

function accountHint(account: string | undefined, service: string): string {
  return account ? `the "${account}" ${service} account` : `the default ${service} account`;
}

// ---- drive ----------------------------------------------------------------

/** Drive's own view of a file, before any export: what a server-side copy needs. */
export interface DriveFileMeta {
  id: string;
  name: string;
  mimeType: string;
  /** Absent for Google-native files, which have no stored bytes. */
  size?: number;
}

/**
 * One Drive file's metadata. A file that is not there is reported with the account
 * that was asked and how to pick another — the likeliest mistake on a gateway
 * with several Drive accounts linked (see fetchDriveAttachment).
 */
export async function getDriveFileMeta(client: DriveMcp, fileId: string, account?: string): Promise<DriveFileMeta> {
  let meta: Awaited<ReturnType<DriveMcp["get"]>>;
  try {
    meta = await client.get(fileId);
  } catch (err) {
    if (err instanceof DriveNotFoundError) {
      throw new FileError(
        404,
        `Drive file "${fileId}" was not found in ${accountHint(account, "Drive")}. It may belong to another ` +
          "linked account — add ?account=<label> to the ref, or drive_account on the older relay tools (see gateway_list_accounts).",
      );
    }
    throw err;
  }
  return {
    id: meta.id,
    name: meta.name,
    mimeType: meta.mimeType,
    ...(meta.size !== undefined && { size: Number(meta.size) }),
  };
}

class DriveSource implements Source {
  readonly driveFileId: string;
  readonly driveAccount?: string;
  private client?: Promise<DriveMcp>;
  private meta?: Promise<FileMeta>;
  /** A native file's export, held between stat() and open(). */
  private exported?: Uint8Array;

  constructor(
    readonly ref: Extract<SourceRef, { kind: "drive" }>,
    private ctx: FileContext,
    private opts: SourceOptions = {},
  ) {
    this.driveFileId = ref.fileId;
    this.driveAccount = ref.account;
  }

  origin(): Promise<string> {
    return this.ctx.origin("drive", this.ref.account);
  }

  private drive(): Promise<DriveMcp> {
    return (this.client ??= this.ctx.drive(this.ref.account));
  }

  stat(): Promise<FileMeta> {
    return (this.meta ??= this.loadMeta());
  }

  private async loadMeta(): Promise<FileMeta> {
    const drive = await this.drive();
    const raw = await getDriveFileMeta(drive, this.ref.fileId, this.ref.account);
    // A caller's export format wins over the default mapping, but only ever
    // applies to a Google-native file: real bytes are never converted.
    const googleNative = raw.mimeType.startsWith("application/vnd.google-apps.");
    const chosen = googleNative ? (this.opts.exportMimeType ?? attachExportFor(raw.mimeType)?.mimeType) : undefined;
    if (chosen) {
      const name = exportedFilename(raw.name, chosen);
      this.exported = await drive.download(raw.id, { name, exportMime: chosen });
      enforceCap(this.exported.byteLength, this.opts.cap ?? "driveExport", `the export of "${name}"`);
      return { name, mimeType: chosen, size: this.exported.byteLength, exportedFrom: raw.mimeType };
    }
    if (googleNative) {
      // Folders, forms, shortcuts, sites: nothing to download or export.
      throw new FileError(415, `"${raw.name}" is a ${raw.mimeType.slice("application/vnd.google-apps.".length)}, which has no file content to transfer`);
    }
    return { name: raw.name, mimeType: raw.mimeType, size: raw.size ?? 0 };
  }

  async open(): Promise<OpenedFile> {
    const meta = await this.stat();
    if (this.exported) {
      const bytes = this.exported;
      this.exported = undefined;
      return { meta, body: bytesStream(bytes) };
    }
    const drive = await this.drive();
    return { meta, body: bytesStream(await drive.download(this.ref.fileId, meta)) };
  }
}

// ---- gmail ----------------------------------------------------------------

class GmailSource implements Source {
  private fetched?: ReturnType<GmailMcp["attachment"]>;

  constructor(
    readonly ref: Extract<SourceRef, { kind: "gmail" }>,
    private ctx: FileContext,
  ) {}

  origin(): Promise<string> {
    return this.ctx.origin("gmail", this.ref.account);
  }

  private attachment(): ReturnType<GmailMcp["attachment"]> {
    return (this.fetched ??= this.ctx.gmail(this.ref.account).then((gmail) => gmail.attachment(this.ref.messageId, this.ref.attachmentId)));
  }

  async stat(): Promise<FileMeta> {
    const { file } = await this.attachment();
    return { name: file.name, mimeType: file.mimeType, size: file.size };
  }

  async open(): Promise<OpenedFile> {
    const body = await (await this.attachment()).open();
    return { meta: await this.stat(), body: body instanceof Uint8Array ? bytesStream(body) : body };
  }
}

// ---- whatsapp -------------------------------------------------------------

/** workerd's refusal for an RPC method the callee does not define, as distinct from one that ran and failed. */
export function isMissingRpcMethod(err: unknown, method: string): boolean {
  if (!(err instanceof Error)) return false;
  return (
    /does not implement (the )?method/i.test(err.message) ||
    err.message.includes(`${method} is not a function`) ||
    /method not found/i.test(err.message)
  );
}

class WhatsAppSource implements Source {
  private opened?: Promise<OpenedFile>;

  constructor(
    readonly ref: Extract<SourceRef, { kind: "wa" }>,
    private ctx: FileContext,
  ) {}

  /**
   * The bridge reports size only alongside the stream, so stat() opens it and
   * keeps it for the open() that follows. A stat with no open must be
   * followed by dispose(), or the bridge's CDN download stays open.
   */
  async stat(): Promise<FileMeta> {
    return (await (this.opened ??= this.load())).meta;
  }

  async dispose(): Promise<void> {
    const pending = this.opened;
    this.opened = undefined;
    if (!pending) return;
    try {
      await (await pending).body.cancel();
    } catch {
      // A load that failed has nothing to release; a cancel that failed has nothing left to do.
    }
  }

  async open(): Promise<OpenedFile> {
    const pending = this.opened ?? this.load();
    this.opened = undefined;
    return pending;
  }

  private async load(): Promise<OpenedFile> {
    const bridge = await this.ctx.whatsapp();
    try {
      return await this.fetch(bridge);
    } catch (err) {
      throw bridgeFailure(err);
    }
  }

  private async fetch(bridge: WhatsAppBridgeApi): Promise<OpenedFile> {
    const { chatJid, messageId } = this.ref;
    // A Durable Object stub answers every property with a callable, so
    // `bridge.openMedia` is always truthy in production; only the call itself
    // shows whether the deployed bridge has the method. (A plain object, as in
    // tests, simply lacks it.)
    if (typeof bridge.openMedia === "function") {
      try {
        const media = await bridge.openMedia(messageId, chatJid);
        return {
          meta: { name: media.filename, mimeType: media.mimeType || "application/octet-stream", size: media.size },
          body: media.body,
        };
      } catch (err) {
        if (!isMissingRpcMethod(err, "openMedia")) throw err;
      }
    }
    // Older bridge: the inline path, with its 2 MB image / 32 KB other caps.
    const media = await bridge.downloadMedia(messageId, chatJid);
    if (!media.ok || !media.base64) {
      throw new FileError(400, media.detail ?? `the bridge returned no media for ${formatRef(this.ref)}`);
    }
    const bytes = base64UrlToBytes(media.base64);
    return {
      meta: {
        name: media.filename ?? `whatsapp-${messageId}`,
        mimeType: media.mimeType ?? "application/octet-stream",
        size: bytes.byteLength,
      },
      body: bytesStream(bytes),
    };
  }
}

// ---- freeagent ------------------------------------------------------------

/**
 * Pass `body` through, failing the stream with a 413 FileError once more than
 * the cap has gone by — for a source whose stated size could be wrong.
 */
export function capStream(body: ReadableStream<Uint8Array>, cap: FileCap, what = "file"): ReadableStream<Uint8Array> {
  const limit = FILE_CAPS[cap];
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > limit) {
          try {
            enforceCap(total, cap, what);
          } catch (err) {
            controller.error(err);
            return;
          }
        }
        controller.enqueue(chunk);
      },
    }),
  );
}

class FreeAgentAttachmentSource implements Source {
  private meta?: Promise<FileMeta>;

  constructor(
    readonly ref: Extract<SourceRef, { kind: "freeagent-attachment" }>,
    private ctx: FileContext,
    private opts: SourceOptions = {},
  ) {}

  origin(): Promise<string> {
    return this.ctx.origin("freeagent");
  }

  stat(): Promise<FileMeta> {
    return (this.meta ??= this.ctx.freeagent().then(async (client) => toMeta(await client.getAttachment(this.ref.id), this.ref.id)));
  }

  async open(): Promise<OpenedFile> {
    const client = await this.ctx.freeagent();
    const { attachment, body } = await client.openAttachment(this.ref.id);
    const meta = toMeta(attachment, this.ref.id);
    if (!this.opts.cap) return { meta, body };
    try {
      enforceCap(meta.size, this.opts.cap, `"${meta.name}"`);
    } catch (err) {
      await body.cancel().catch(() => {});
      throw err;
    }
    return { meta, body: capStream(body, this.opts.cap, `"${meta.name}"`) };
  }
}

function toMeta(
  attachment: { file_name?: string; content_type?: string; file_size?: number | string },
  id: string,
): FileMeta {
  const size = Number(attachment.file_size ?? 0);
  return {
    name: attachment.file_name || `freeagent-attachment-${id}`,
    mimeType: attachment.content_type || "application/octet-stream",
    size: Number.isFinite(size) && size >= 0 ? size : 0,
  };
}

// ---- transit --------------------------------------------------------------

/** The file-facing part of a staged file: what a caller is shown. */
function stagedMeta({ name, mimeType, size, md5 }: FileMeta): FileMeta {
  return { name, mimeType, size, ...(md5 && { md5 }) };
}

class TransitSource implements Source {
  constructor(
    readonly ref: Extract<SourceRef, { kind: "transit" }>,
    private ctx: FileContext,
  ) {}

  async stat(): Promise<FileMeta> {
    return stagedMeta(await this.ctx.staging().stat(this.ref.id));
  }

  async open(): Promise<OpenedFile> {
    const { file, body } = await this.ctx.staging().open(this.ref.id);
    return { meta: stagedMeta(file), body };
  }

  /** A copy of a staged file still belongs to the account the first one came from. */
  async origin(): Promise<string | undefined> {
    return (await this.ctx.staging().stat(this.ref.id)).origin;
  }
}

export function makeSource(ref: SourceRef, ctx: FileContext, opts: SourceOptions = {}): Source {
  switch (ref.kind) {
    case "drive":
      return new DriveSource(ref, ctx, opts);
    case "gmail":
      return new GmailSource(ref, ctx);
    case "wa":
      return new WhatsAppSource(ref, ctx);
    case "freeagent-attachment":
      return new FreeAgentAttachmentSource(ref, ctx, opts);
    case "transit":
      return new TransitSource(ref, ctx);
  }
}
