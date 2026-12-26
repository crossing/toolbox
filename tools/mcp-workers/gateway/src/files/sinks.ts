// Sinks: where a transfer's bytes go. Drive and staging take a stream; the rest
// take the whole file in one request body (a MIME message, a bridge RPC, a
// base64 JSON field), so each declares the FILE_CAPS entry the transfer checks
// against stat() before any bytes are read.
//
//   drive:folder/<id>      resumable upload, streamed — or, when the source is
//                          already a Drive file in the same account, no bytes
//                          at all: out of the old Drive `_Transit` folder it
//                          is moved (same file id), anything else is copied.
//   drive:folder/_Transit  the staging bucket, not Drive (staging.ts).
//   gmail:draft/<id>       spliced into the stored draft, as gmail_attach_drive_file does.
//   wa:send/<recipient>    bridge.sendFile. Sending cannot be undone; the
//                          calling tool asks for confirm before it gets here.
//   freeagent:<target>/<id> PUT of { attachment: { data, file_name, content_type } },
//                          the shape the freeagent CLI's `attach` commands send.
//                          The record that comes back is sanitized: no presigned
//                          attachment URLs reach the caller.

import { DRIVE, FILE_FIELDS } from "../drive";
import { DriveMcp, uploadBytes, type DriveClient } from "../drivemcp";
import { GmailMcp, type GmailClient } from "../gmailmcp";
import { draftAttachRoom, loadDraftForAttach, saveDraftWithAttachment, type DraftForAttach } from "../gmail";
import { FREEAGENT_BASE_URL, FreeAgentApiError, sanitizeFreeagent } from "../freeagentapi";
import type { GoogleClient } from "../googleapi";
import { bytesToBase64 } from "../mime";
import { formatRef } from "./refs";
import { bridgeFailure, bytesStream, type FileContext } from "./sources";
import { newStagedId } from "./staging";
import { findTransitFolder } from "./transit";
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

/** Drive file JSON fields a Drive sink returns; md5 so a caller can verify the bytes. */
export const DRIVE_RESULT_FIELDS = `${FILE_FIELDS},md5Checksum`;

interface DriveResultJson {
  id?: string;
  name?: string;
  size?: string;
  md5Checksum?: string;
}

function driveResult(file: DriveResultJson, account: string | undefined, fallback: FileMeta): SinkResult {
  if (!file.id) throw new FileError(502, "Drive accepted the file but returned no id");
  return {
    ref: formatRef({ kind: "drive", fileId: file.id, ...(account !== undefined && { account }) }),
    name: file.name ?? fallback.name,
    size: file.size !== undefined ? Number(file.size) : fallback.size,
    result: file,
  };
}

// ---- drive ----------------------------------------------------------------

class DriveFolderSink implements Sink {
  constructor(
    readonly ref: Extract<SinkRef, { kind: "drive-folder" }>,
    private ctx: FileContext,
  ) {}

  private client?: Promise<DriveClient>;

  private drive(): Promise<DriveClient> {
    return (this.client ??= this.ctx.drive(this.ref.account));
  }

  /** Over REST a file of any size streams through; over MCP it has to fit in one message. */
  async precheck(meta: FileMeta): Promise<void> {
    if ((await this.drive()) instanceof DriveMcp) enforceCap(meta.size, "googleMcp", `"${meta.name}"`);
  }

  async put(meta: FileMeta, body: SinkBody, source?: Source): Promise<SinkResult> {
    const drive = await this.drive();
    if (drive instanceof DriveMcp) {
      const bytes = await readAll(body, "googleMcp", `"${meta.name}"`);
      const file = await drive.create(uploadBytes({ name: meta.name, mimeType: meta.mimeType, parentId: this.ref.parentId }, bytes));
      const result = driveResult(file, this.ref.account, { ...meta, size: bytes.byteLength });
      // Only a staged file is deleted on the strength of this, so only one pays for it.
      if (source?.ref.kind !== "transit") return result;
      const verified = await drive.holds(file, bytes).catch(() => undefined);
      return verified === undefined ? result : { ...result, verified };
    }
    const stream = body instanceof Uint8Array ? bytesStream(body) : body;
    const size = body instanceof Uint8Array ? body.byteLength : meta.size;
    const session = await drive.startResumableUpload(
      { name: meta.name, mimeType: meta.mimeType, parents: [this.ref.parentId] },
      meta.mimeType,
      size,
      { query: { fields: DRIVE_RESULT_FIELDS } },
    );
    const file = (await drive.uploadToSession(session, stream, size)) as DriveResultJson;
    return driveResult(file, this.ref.account, meta);
  }

  /**
   * Server-side, no bytes through the Worker. The caller has established the
   * source is in this sink's account. Out of the old `_Transit` folder the file is moved —
   * same id, so a ref handed out earlier still resolves; otherwise copied.
   * A move also untrashes: a file the sweep already trashed keeps its parents,
   * so it still reads as in `_Transit`, and reparenting alone would leave it
   * hidden in the PARA folder until Drive purged it.
   */
  async fromDrive(fileId: string, _account: string | undefined, meta: FileMeta, inTransit: boolean): Promise<SinkResult> {
    const drive = await this.drive();
    const parent = this.ref.parentId;
    if (drive instanceof DriveMcp) return driveResult(await drive.copy(fileId, parent, meta.name), this.ref.account, meta);
    const id = encodeURIComponent(fileId);
    if (inTransit) {
      const transit = await findTransitFolder(drive, this.ctx.vault);
      // Already where it is going: at most a rename.
      const removeParents = transit && transit !== parent ? transit : undefined;
      const file = (await drive.sendJson(
        "PATCH",
        `${DRIVE}/files/${id}`,
        { name: meta.name, trashed: false },
        {
          ...(removeParents && { addParents: parent, removeParents }),
          fields: DRIVE_RESULT_FIELDS,
          supportsAllDrives: true,
        },
      )) as DriveResultJson;
      return driveResult(file, this.ref.account, meta);
    }
    const file = (await drive.sendJson(
      "POST",
      `${DRIVE}/files/${id}/copy`,
      { name: meta.name, parents: [parent] },
      { fields: DRIVE_RESULT_FIELDS, supportsAllDrives: true },
    )) as DriveResultJson;
    return driveResult(file, this.ref.account, meta);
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
  readonly cap: FileCap = "gmailDraftAttachments";
  /** Loaded once: precheck reads it to measure the room, put writes it back. */
  private draft?: Promise<DraftForAttach>;

  constructor(
    readonly ref: Extract<SinkRef, { kind: "gmail-draft" }>,
    private ctx: FileContext,
  ) {}

  private client?: Promise<GmailClient>;

  private gmail(): Promise<GmailClient> {
    return (this.client ??= this.ctx.gmail(this.ref.account));
  }

  private load(gmail: GoogleClient): Promise<DraftForAttach> {
    return (this.draft ??= loadDraftForAttach(gmail, this.ref.draftId));
  }

  /** The draft's own size narrows the cap; refused before the source is opened. */
  async precheck(meta: FileMeta): Promise<void> {
    const gmail = await this.gmail();
    if (gmail instanceof GmailMcp) {
      enforceCap(meta.size, "googleMcp", `"${meta.name}"`);
      return gmail.assertNoAttachments(this.ref.draftId);
    }
    const room = draftAttachRoom(await this.load(gmail));
    if (meta.size > room) {
      throw new FileError(
        413,
        `"${meta.name}" is ${meta.size} bytes; draft "${this.ref.draftId}" has room for ${room} more before Gmail's ` +
          "25 MB message limit. Send a Drive link in the body instead.",
      );
    }
  }

  async put(meta: FileMeta, body: SinkBody): Promise<SinkResult> {
    const gmail = await this.gmail();
    try {
      await this.precheck(meta);
    } catch (err) {
      // Called without the transfer's precheck: release the bytes unread.
      if (!(body instanceof Uint8Array)) await body.cancel();
      throw err;
    }
    if (gmail instanceof GmailMcp) {
      const bytes = await readAll(body, "googleMcp", `"${meta.name}"`);
      const attachment = { filename: meta.name, mimeType: meta.mimeType, base64: bytesToBase64(bytes) };
      const result = await gmail.updateDraft(this.ref.draftId, { attachments: [attachment] });
      return { name: meta.name, size: bytes.byteLength, result };
    }
    const draft = await this.load(gmail);
    const bytes = await readAll(body, this.cap, `"${meta.name}"`);
    const { result, messageBytes } = await saveDraftWithAttachment(gmail, this.ref.draftId, draft, {
      filename: meta.name,
      mimeType: meta.mimeType,
      base64: bytesToBase64(bytes),
    });
    return { name: meta.name, size: bytes.byteLength, result: { ...result, messageBytes } };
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
