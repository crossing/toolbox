// Drive through Google's MCP server, answering in the shapes the REST API
// gives, so the tools and the file layer read the same either way.
//
// What the server cannot do, compared with REST:
//   - stream: a file travels as base64 inside one JSON message, so its size is
//     capped (FILE_CAPS.googleMcp);
//   - report a checksum: an upload is checked by reading it back;
//   - replace the content of a Google-native file (it takes revisions of stored
//     files only);
//   - sort by anything but modified or viewed time.

import { FileError, enforceCap } from "./files/types";
import type { GoogleClient } from "./googleapi";
import { GoogleApprovalRequiredError, ApprovalPendingError, GoogleMcpError, type GoogleMcpClient } from "./googlemcp";
import { base64UrlToBytes, bytesToBase64 } from "./mime";

export type DriveClient = GoogleClient | DriveMcp;
export type GetDriveClient = (account?: string) => Promise<DriveClient>;

const GOOGLE_APPS = "application/vnd.google-apps.";
export const FOLDER_MIME = `${GOOGLE_APPS}folder`;

type Json = Record<string, unknown>;

/** A file as the REST tools have always described it. */
export interface DriveFileJson {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
  parents?: string[];
  webViewLink?: string;
  trashed?: boolean;
  owners?: { emailAddress: string }[];
}

/** Drive said the file does not exist, or this account cannot see it. */
export class DriveNotFoundError extends GoogleMcpError {}

const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

function toFile(raw: unknown): DriveFileJson {
  const file = (typeof raw === "object" && raw !== null ? raw : {}) as Json;
  const id = text(file.id);
  if (!id) throw new GoogleMcpError("Google Drive sent a file without an id. If this was a change, check whether it was made before trying again.");
  const size = typeof file.fileSize === "number" ? String(file.fileSize) : text(file.fileSize);
  const parent = text(file.parentId);
  const owner = text(file.owner);
  return {
    id,
    name: text(file.title) ?? id,
    mimeType: text(file.mimeType) ?? "application/octet-stream",
    ...(size !== undefined && { size }),
    ...(text(file.createdTime) && { createdTime: text(file.createdTime) }),
    ...(text(file.modifiedTime) && { modifiedTime: text(file.modifiedTime) }),
    ...(parent && { parents: [parent] }),
    ...(text(file.viewUrl) && { webViewLink: text(file.viewUrl) }),
    ...(typeof file.trashed === "boolean" && { trashed: file.trashed }),
    ...(owner && { owners: [{ emailAddress: owner }] }),
  };
}

/**
 * The REST search syntax, which the tool has always taken, in the MCP server's:
 * a few terms have other names there. Quoted strings are left alone.
 */
export function translateDriveQuery(query: string): string {
  return query.replace(
    /('(?:[^'\\]|\\.)*')(?:\s+in\s+(parents|owners)\b)?|\bname\b|\bsharedWithMe\b(?!\s*!?=)/g,
    (match, literal: string | undefined, list: string | undefined) => {
      if (literal === undefined) return match === "name" ? "title" : "sharedWithMe = true";
      if (list === "parents") return `parentId = ${literal}`;
      if (list === "owners") return `owner = ${literal}`;
      return match;
    },
  );
}

const ORDERS = /^(modifiedTime|viewedByMeTime)(\s+(asc|desc))?$/;

/** What the new file holds: nothing, text, or bytes. */
export interface NewDriveFile {
  name: string;
  parentId?: string;
  mimeType?: string;
  text?: string;
  base64?: string;
}

/** Only stored files can be given new content over MCP. */
const NATIVE_CONTENT =
  "is a Google-native file, and Google's MCP server cannot replace the content of one. Edit it in Google Docs or Sheets, or create a new file.";

export class DriveMcp {
  constructor(private client: GoogleMcpClient) {}

  private async call(name: string, args: Json): Promise<unknown> {
    try {
      return await this.client.callTool("drive", name, args);
    } catch (err) {
      const plain = err instanceof GoogleMcpError && !(err instanceof ApprovalPendingError) && !(err instanceof GoogleApprovalRequiredError);
      if (plain && /not[ _]found/i.test(err.message)) throw new DriveNotFoundError(err.message);
      throw err;
    }
  }

  async search(opts: { query?: string; pageSize: number; orderBy: string }): Promise<{ files: DriveFileJson[] }> {
    if (!ORDERS.test(opts.orderBy.trim())) {
      throw new FileError(400, `cannot order by "${opts.orderBy}": this account is reached through Google's MCP server, which sorts by modifiedTime or viewedByMeTime (asc or desc) only`);
    }
    const reply = (await this.call("search_files", {
      ...(opts.query && { query: translateDriveQuery(opts.query) }),
      pageSize: opts.pageSize,
      orderBy: opts.orderBy.trim(),
      excludeContentSnippets: true,
    })) as { files?: unknown[] };
    return { files: (reply.files ?? []).map(toFile) };
  }

  async get(fileId: string): Promise<DriveFileJson> {
    return toFile(await this.call("get_file_metadata", { fileId, excludeContentSnippets: true }));
  }

  /** A file's bytes, or a Google-native file's export. `size` is what Drive reported, checked before the download. */
  async download(fileId: string, what: { name: string; size?: number; exportMime?: string }): Promise<Uint8Array> {
    enforceCap(what.size ?? 0, "googleMcp", `"${what.name}"`);
    const reply = (await this.call("download_file_content", {
      fileId,
      ...(what.exportMime && { exportMimeType: what.exportMime }),
    })) as { content?: unknown };
    // An empty file may come back without the field, but only an empty one.
    if (typeof reply.content !== "string" && what.size !== 0) throw new GoogleMcpError(`Google Drive sent no content for "${what.name}"`);
    const bytes = base64UrlToBytes(typeof reply.content === "string" ? reply.content : "");
    if (what.size !== undefined && !what.exportMime && bytes.byteLength !== what.size) {
      throw new GoogleMcpError(`Google Drive sent ${bytes.byteLength} bytes of "${what.name}", which has ${what.size}`);
    }
    return bytes;
  }

  async create(file: NewDriveFile): Promise<DriveFileJson> {
    const native = file.mimeType?.startsWith(GOOGLE_APPS) ?? false;
    const args: Json = { title: file.name, ...(file.parentId && { parentId: file.parentId }) };
    if (file.text === undefined && file.base64 === undefined) {
      args.contentMimeType = file.mimeType ?? FOLDER_MIME;
      if (!native && file.mimeType) Object.assign(args, { textContent: "", disableConversionToGoogleType: true });
    } else if (native) {
      // The server converts by the type of what it is given, not to a named one.
      const from = { document: "text/plain", spreadsheet: "text/csv" }[file.mimeType!.slice(GOOGLE_APPS.length)];
      if (!from || file.text === undefined) {
        throw new FileError(415, "Google's MCP server only converts text into a Google Doc, or CSV text into a Google Sheet");
      }
      Object.assign(args, { textContent: file.text, contentMimeType: from });
    } else {
      Object.assign(args, contentArgs(file), { disableConversionToGoogleType: true });
    }
    return toFile(await this.call("create_file", args));
  }

  async copy(fileId: string, parentId: string, name: string): Promise<DriveFileJson> {
    return toFile(await this.call("copy_file", { fileId, parentId, title: name }));
  }

  /** `parentId` replaces the folder the file is in. */
  async update(fileId: string, change: { name?: string; description?: string; parentId?: string }): Promise<DriveFileJson> {
    return toFile(
      await this.call("update_file", {
        fileId,
        ...(change.name !== undefined && { title: change.name }),
        ...(change.description !== undefined && { description: change.description }),
        ...(change.parentId !== undefined && { parentId: change.parentId }),
      }),
    );
  }

  async replaceContent(fileId: string, content: { text?: string; base64?: string; mimeType?: string }): Promise<DriveFileJson> {
    const before = await this.get(fileId);
    if (before.mimeType.startsWith(GOOGLE_APPS)) throw new FileError(415, `"${before.name}" ${NATIVE_CONTENT}`);
    // Text keeps the file's own type: a Markdown note stays one.
    const mimeType = content.mimeType ?? (content.text !== undefined ? before.mimeType : undefined);
    await this.call("upload_file_revision", { fileId, ...contentArgs({ ...content, mimeType }) });
    return this.get(fileId);
  }

  async trash(fileId: string): Promise<{ id: string; trashed: true }> {
    await this.call("trash_file", { fileId });
    return { id: fileId, trashed: true };
  }

  /** Whether Drive holds exactly `bytes`. The server reports no checksum, so this reads the file back. */
  async holds(file: DriveFileJson, bytes: Uint8Array): Promise<boolean> {
    if (file.size !== undefined && Number(file.size) !== bytes.byteLength) return false;
    const stored = await this.download(file.id, { name: file.name, ...(bytes.byteLength === 0 && { size: 0 }) });
    return stored.byteLength === bytes.byteLength && stored.every((byte, i) => byte === bytes[i]);
  }
}

function contentArgs(content: { text?: string; base64?: string; mimeType?: string }): Json {
  if (content.text !== undefined) {
    enforceCap(content.text.length, "googleMcp", "the text");
    return { textContent: content.text, contentMimeType: content.mimeType ?? "text/plain" };
  }
  const base64 = content.base64 ?? "";
  enforceCap(Math.floor((base64.length * 3) / 4), "googleMcp", "the content");
  return { base64Content: base64, contentMimeType: content.mimeType ?? "application/octet-stream" };
}

export function uploadBytes(file: { name: string; mimeType: string; parentId: string }, bytes: Uint8Array): NewDriveFile {
  return { ...file, base64: bytesToBase64(bytes) };
}

