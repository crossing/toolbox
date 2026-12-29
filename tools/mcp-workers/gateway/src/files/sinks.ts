// Sinks: where a transfer's bytes go. Staging takes a stream; the rest take the
// whole file in one request body (an MCP message, a bridge RPC, a base64 JSON
// field), so each declares the FILE_CAPS entry the transfer checks against
// stat() before any bytes are read.
//
//   drive:folder/<id>      uploaded in one message — or, when the source is
//                          already a Drive file in the same account, copied by
//                          Drive with no bytes moved.
//   drive:folder/_Transit  the staging bucket, not Drive (staging.ts).
//   gmail:draft/<id>       is added to the files the gateway attached before.
//   wa:send/<recipient>    bridge.sendFile. Sending cannot be undone; the
//                          calling tool asks for confirm before it gets here.
//   freeagent:<target>/<id> PUT of { attachment: { data, file_name, content_type } },
//                          the shape the freeagent CLI's `attach` commands send.
//                          The record that comes back is sanitized: no presigned
//                          attachment URLs reach the caller.

import { uploadBytes, type DriveFileJson, type DriveMcp } from "../drivemcp";
import type { GmailMcp } from "../gmailmcp";
import { FREEAGENT_BASE_URL, FreeAgentApiError, sanitizeFreeagent } from "../freeagentapi";
import { bytesToBase64, MAX_ATTACHMENTS } from "../mime";
import { formatRef } from "./refs";
import { bridgeFailure, type FileContext } from "./sources";
import { newStagedId } from "./staging";
import {
  enforceCap,
  FileError,
  readAll,
  TRANSIT_FOLDER,
  type FileCap,
  type FileMeta,
  type FreeAgentTarget,
  type Sink,
  type SinkBody,
  type SinkRef,
  type SinkResult,
  type Source,
} from "./types";

/** Per-transfer extras some sinks use; ignored by the rest. */
export interface SinkOptions {
  /** WhatsApp: caption for an image or video. */
  caption?: string;
  /** WhatsApp: how the recipient's client presents it; inferred from the name when omitted. */
  mediaType?: "image" | "video" | "audio" | "document";
  /** FreeAgent: the attachment's description. */
  description?: string;
}

function driveResult(file: DriveFileJson, account: string | undefined, fallback: FileMeta): SinkResult {
  return {
    ref: formatRef({ kind: "drive", fileId: file.id, ...(account !== undefined && { account }) }),
    name: file.name,
    size: file.size !== undefined ? Number(file.size) : fallback.size,
    result: file,
  };
}

// ---- drive ----------------------------------------------------------------

class DriveFolderSink implements Sink {
  readonly cap: FileCap = "googleMcp";

  constructor(
    readonly ref: Extract<SinkRef, { kind: "drive-folder" }>,
    private ctx: FileContext,
  ) {}

  private client?: Promise<DriveMcp>;

  private drive(): Promise<DriveMcp> {
    return (this.client ??= this.ctx.drive(this.ref.account));
  }

  async put(meta: FileMeta, body: SinkBody, source?: Source): Promise<SinkResult> {
    const drive = await this.drive();
    const bytes = await readAll(body, this.cap, `"${meta.name}"`);
    const file = await drive.create(uploadBytes({ name: meta.name, mimeType: meta.mimeType, parentId: this.ref.parentId }, bytes));
    const result = driveResult(file, this.ref.account, { ...meta, size: bytes.byteLength });
    // Only a staged file is deleted on the strength of this, so only one pays for it.
    if (source?.ref.kind !== "transit") return result;
    const verified = await drive.holds(file, bytes).catch(() => undefined);
    return verified === undefined ? result : { ...result, verified };
  }

  /** Server-side, no bytes through the Worker. The caller has established the source is in this sink's account. */
  async fromDrive(fileId: string, meta: FileMeta): Promise<SinkResult> {
    const drive = await this.drive();
    return driveResult(await drive.copy(fileId, this.ref.parentId, meta.name), this.ref.account, meta);
  }
}

// ---- transit --------------------------------------------------------------

class TransitSink implements Sink {
  readonly cap: FileCap = "transit";

  constructor(
    readonly ref: Extract<SinkRef, { kind: "drive-folder" }>,
    private ctx: FileContext,
  ) {}

  async precheck(): Promise<void> {
    // refs.ts refuses this too; the relay tools build sinks without parsing.
    if (this.ref.account !== undefined) {
      throw new FileError(400, "_Transit is the gateway's own staging area; drop the account, or name a folder id in that account");
    }
  }

  async put(meta: FileMeta, body: SinkBody, source?: Source): Promise<SinkResult> {
    // Asked first: a copy whose account cannot be named must not be kept,
    // because unlinking that account could never find it.
    const origin = await source?.origin?.();
    const size = body instanceof Uint8Array ? body.byteLength : meta.size;
    const file = await this.ctx.staging().put(newStagedId(), { ...meta, size }, body, origin);
    return {
      ref: formatRef({ kind: "transit", id: file.id }),
      name: file.name,
      size: file.size,
      result: { mimeType: file.mimeType, ...(file.md5 && { md5: file.md5 }), expires_at: new Date(file.expiresAt).toISOString() },
    };
  }
}

// ---- gmail ----------------------------------------------------------------

class GmailDraftSink implements Sink {
  readonly cap: FileCap = "googleMcp";
  private client?: Promise<GmailMcp>;

  constructor(
    readonly ref: Extract<SinkRef, { kind: "gmail-draft" }>,
    private ctx: FileContext,
  ) {}

  private gmail(): Promise<GmailMcp> {
    return (this.client ??= this.ctx.gmail(this.ref.account));
  }

  /** The draft keeps the files it has, so they must be known and leave room; checked before the source is opened. */
  async precheck(meta: FileMeta): Promise<void> {
    await this.existing(meta.size);
  }

  private async existing(adding: number) {
    const files = await (await this.gmail()).draftFiles(this.ref.draftId);
    if (files.length >= MAX_ATTACHMENTS) throw new FileError(400, `the draft already has ${files.length} attachments, which is the most it can have`);
    enforceCap(files.reduce((sum, file) => sum + file.size, adding), this.cap, "the draft's attachments together");
    return files;
  }

  async put(meta: FileMeta, body: SinkBody): Promise<SinkResult> {
    let existing: Awaited<ReturnType<typeof this.existing>>;
    try {
      // Again, right before the change: the draft may have been edited meanwhile.
      existing = await this.existing(meta.size);
    } catch (err) {
      if (!(body instanceof Uint8Array)) await body.cancel();
      throw err;
    }
    const bytes = await readAll(body, this.cap, `"${meta.name}"`);
    const attachment = { filename: meta.name, mimeType: meta.mimeType, base64: bytesToBase64(bytes) };
    const result = await (await this.gmail()).updateDraft(this.ref.draftId, { attachments: [attachment] }, existing);
    return { name: meta.name, size: bytes.byteLength, result };
  }
}

// ---- whatsapp -------------------------------------------------------------

class WhatsAppSendSink implements Sink {
  readonly cap: FileCap = "whatsappSend";

  constructor(
    readonly ref: Extract<SinkRef, { kind: "wa-send" }>,
    private ctx: FileContext,
    private opts: SinkOptions,
  ) {}

  async put(meta: FileMeta, body: SinkBody): Promise<SinkResult> {
    const bytes = await readAll(body, this.cap, `"${meta.name}"`);
    const bridge = await this.ctx.whatsapp();
    let sent: Awaited<ReturnType<typeof bridge.sendFile>>;
    try {
      sent = await bridge.sendFile(this.ref.recipient, meta.name, bytesToBase64(bytes), this.opts.mediaType, this.opts.caption);
    } catch (err) {
      throw bridgeFailure(err);
    }
    if (!sent.ok) {
      // The bridge's answer rides along, so a caller can say what was fetched as well as why it was refused.
      throw new FileError(502, sent.detail ?? "the WhatsApp bridge refused the file", {
        ...sent,
        filename: meta.name,
        size: bytes.byteLength,
        mimeType: meta.mimeType,
      });
    }
    return { name: meta.name, size: bytes.byteLength, result: sent };
  }
}

// ---- freeagent ------------------------------------------------------------

/** Resource path and request-body key per attachable FreeAgent record. */
export const FREEAGENT_RESOURCES: Record<FreeAgentTarget, { path: string; key: string }> = {
  bill: { path: "bills", key: "bill" },
  explanation: { path: "bank_transaction_explanations", key: "bank_transaction_explanation" },
  expense: { path: "expenses", key: "expense" },
};

/** The PUT body that attaches a file, matching the freeagent CLI's Attachment struct. */
export function freeagentAttachmentBody(
  target: FreeAgentTarget,
  meta: Pick<FileMeta, "name" | "mimeType">,
  bytes: Uint8Array,
  description?: string,
): Record<string, unknown> {
  return {
    [FREEAGENT_RESOURCES[target].key]: {
      attachment: {
        data: bytesToBase64(bytes),
        file_name: meta.name,
        content_type: meta.mimeType || "application/octet-stream",
        ...(description !== undefined && { description }),
      },
    },
  };
}

class FreeAgentSink implements Sink {
  readonly cap: FileCap = "freeagentAttachment";

  constructor(
    readonly ref: Extract<SinkRef, { kind: "freeagent" }>,
    private ctx: FileContext,
    private opts: SinkOptions,
  ) {}

  async put(meta: FileMeta, body: SinkBody): Promise<SinkResult> {
    const bytes = await readAll(body, this.cap, `"${meta.name}"`);
    const url = `${FREEAGENT_BASE_URL}/${FREEAGENT_RESOURCES[this.ref.target].path}/${this.ref.id}`;
    const client = await this.ctx.freeagent();
    let result: unknown;
    try {
      result = await client.putUrl(url, freeagentAttachmentBody(this.ref.target, meta, bytes, this.opts.description));
    } catch (err) {
      // FreeAgent's own words ("attachable is locked") do not say what to do.
      if (err instanceof FreeAgentApiError && err.status === 422 && /locked/i.test(err.message)) {
        throw new FileError(
          422,
          `FreeAgent ${this.ref.target} ${this.ref.id} is in a locked accounting period and refuses attachments ` +
            `(${err.message}). Attach to a record in an open period, or unlock the period in FreeAgent first.`,
        );
      }
      throw err;
    }
    // The client sanitizes already; this keeps the guarantee local to the sink.
    return { name: meta.name, size: bytes.byteLength, result: sanitizeFreeagent(result) };
  }
}

export function makeSink(ref: SinkRef, ctx: FileContext, opts: SinkOptions = {}): Sink {
  switch (ref.kind) {
    case "drive-folder":
      if (ref.parentId === TRANSIT_FOLDER) return new TransitSink(ref, ctx);
      return new DriveFolderSink(ref, ctx);
    case "gmail-draft":
      return new GmailDraftSink(ref, ctx);
    case "wa-send":
      return new WhatsAppSendSink(ref, ctx, opts);
    case "freeagent":
      return new FreeAgentSink(ref, ctx, opts);
  }
}
