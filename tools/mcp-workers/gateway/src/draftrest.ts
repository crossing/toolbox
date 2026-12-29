// The one place the gateway still calls Gmail's REST API: reading one draft,
// its files included, and setting its From address. Google's MCP server has no From parameter
// anywhere, refuses get_message on a draft and never lists a draft's files.
//
// Google's policy wants agents on MCP, so this is a deliberate exception,
// taken by the owner, and it is kept to drafts.get and drafts.update. Do not add to it:
// anything the MCP server can do goes through gmailmcp.ts.

import { boundFetch, type Fetcher } from "@toolbox/mcp-shared";
import PostalMime from "postal-mime";
import { FileError } from "./files/types";
import { GmailNotFoundError } from "./gmailmcp";
import { GoogleMcpError } from "./googlemcp";
import { base64UrlToBytes, bytesToBase64, type OutgoingAttachment } from "./mime";

const DRAFTS = "https://gmail.googleapis.com/gmail/v1/users/me/drafts";
const UPLOAD = "https://gmail.googleapis.com/upload/gmail/v1/users/me/drafts";
const BODY_CHAR_CAP = 20000;
/** The whole message is held in memory more than once while its header is changed. */
const REWRITE_BYTE_CAP = 18 * 1024 * 1024;

export interface DraftTokens {
  token(): Promise<string>;
  invalidate(failed: string): Promise<string>;
}

interface Part {
  mimeType?: string;
  filename?: string;
  headers?: { name?: string; value?: string }[];
  body?: { data?: string; size?: number };
  parts?: Part[];
}

interface RawDraft {
  id?: string;
  message?: { id?: string; threadId?: string; sizeEstimate?: number; raw?: string; payload?: Part };
}

export interface DraftView {
  id: string;
  message: { id: string; threadId: string };
  from: string;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  date: string;
  body: string;
  bodyMimeType: string;
  attachments: { filename: string; mimeType: string; size: number }[];
}

/** The bare address of a From header, lower case. */
export function addressOf(from: string): string {
  return (/<([^<>]*)>\s*$/.exec(from)?.[1] ?? from).trim().toLowerCase();
}

function view(draft: RawDraft): DraftView {
  const { message = {} } = draft;
  const header = (name: string) => message.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value ?? "";
  const attachments: DraftView["attachments"] = [];
  let plain = "";
  let html = "";
  const walk = (part: Part) => {
    const type = part.mimeType ?? "";
    // Unnamed ones count too: whatever is not body text is lost when the draft is rebuilt.
    if (part.filename || (type && !/^(multipart\/|text\/(plain|html)$)/i.test(type))) {
      attachments.push({ filename: part.filename || "(unnamed)", mimeType: part.mimeType ?? "application/octet-stream", size: part.body?.size ?? 0 });
      return;
    }
    if (part.body?.data) {
      if (part.mimeType === "text/plain") plain ||= new TextDecoder().decode(base64UrlToBytes(part.body.data));
      if (part.mimeType === "text/html") html ||= new TextDecoder().decode(base64UrlToBytes(part.body.data));
    }
    part.parts?.forEach(walk);
  };
  if (message.payload) walk(message.payload);
  const body = plain || html;
  return {
    id: draft.id ?? "",
    message: { id: message.id ?? "", threadId: message.threadId ?? "" },
    from: header("from"),
    to: header("to"),
    cc: header("cc"),
    bcc: header("bcc"),
    subject: header("subject"),
    date: header("date"),
    body: body.length > BODY_CHAR_CAP ? `${body.slice(0, BODY_CHAR_CAP)}\n…[truncated]` : body,
    bodyMimeType: plain ? "text/plain" : html ? "text/html" : "",
    attachments,
  };
}

/** Where the blank line that ends the headers starts. */
function headerEnd(message: Uint8Array): number {
  for (let i = 0; i < message.length; i++) {
    if (message[i] !== 10) continue;
    if (message[i + 1] === 10 || (message[i + 1] === 13 && message[i + 2] === 10)) return i + 1;
  }
  throw new GoogleMcpError("Gmail sent a draft without a body. Nothing was changed.");
}

/**
 * The message with another From address, every other byte as it was. The
 * display name is kept as it is written there, encoding included. Third comes
 * the address it had.
 */
export function withFrom(message: Uint8Array, address: string): [string, Uint8Array, string] {
  const end = headerEnd(message);
  // One character per byte, so an unusual header survives the round trip.
  let head = "";
  for (let i = 0; i < end; i++) head += String.fromCharCode(message[i]!);
  const field = /^From:((?:.*(?:\r?\n[ \t].*)*))(\r?\n)/im;
  const current = field.exec(head);
  const name = current ? (/^([\s\S]*?)<[^<>]*>\s*$/.exec(current[1]!)?.[1] ?? "").trim() : "";
  const line = `From: ${name ? `${name} ` : ""}<${address}>\r\n`;
  return [current ? head.replace(field, () => line) : line + head, message.subarray(end), current ? addressOf(current[1]!) : ""];
}

const latin1 = (value: string): Uint8Array<ArrayBuffer> => Uint8Array.from(value, (char) => char.charCodeAt(0));

export class DraftRest {
  constructor(
    private tokens: DraftTokens,
    private fetcher: Fetcher = boundFetch,
  ) {}

  private async send(draftId: string, url: string, init: RequestInit): Promise<RawDraft> {
    const attempt = (token: string) =>
      this.fetcher(url, { ...init, headers: { ...init.headers, authorization: `Bearer ${token}`, accept: "application/json" } });
    const token = await this.tokens.token();
    let response = await attempt(token);
    if (response.status === 401) {
      await response.body?.cancel();
      response = await attempt(await this.tokens.invalidate(token));
    }
    if (response.ok) return (await response.json()) as RawDraft;
    const said = await response
      .json()
      .then((body) => (body as { error?: { message?: unknown } }).error?.message)
      .catch(() => undefined);
    if (response.status === 404) {
      throw new GmailNotFoundError(`draft "${draftId}" was not found in this mailbox. Draft ids come from gmail_list_drafts and are not message ids.`);
    }
    throw new GoogleMcpError(`Gmail: ${typeof said === "string" ? said : "the request failed"} (status ${response.status})`);
  }

  private fetchDraft(draftId: string, format: "full" | "raw"): Promise<RawDraft> {
    return this.send(draftId, `${DRAFTS}/${encodeURIComponent(draftId)}?format=${format}`, {});
  }

  async read(draftId: string): Promise<DraftView> {
    return view(await this.fetchDraft(draftId, "full"));
  }

  private async rawMessage(draftId: string): Promise<{ messageId: string; threadId?: string; bytes: Uint8Array }> {
    const { id = "", threadId, raw } = (await this.fetchDraft(draftId, "raw")).message ?? {};
    if (!raw) throw new GoogleMcpError("Gmail did not send the draft's content. Nothing was changed.");
    if ((raw.length * 3) / 4 > REWRITE_BYTE_CAP) {
      throw new FileError(413, "the draft is too large to change here. Nothing was changed; it can be changed in Gmail.");
    }
    return { messageId: id, threadId, bytes: base64UrlToBytes(raw) };
  }

  /**
   * The draft's files with their bytes, and the message id they belong to.
   * Refused when a picture is part of the text: the MCP server would save it
   * as an ordinary attachment and leave a hole where it was.
   */
  async files(draftId: string): Promise<{ messageId: string; files: OutgoingAttachment[] }> {
    const { messageId, bytes } = await this.rawMessage(draftId);
    const mail = await PostalMime.parse(bytes, { rfc822Attachments: true, forceRfc822Attachments: true });
    const files = mail.attachments.map(({ filename, mimeType, content, contentId, related }) => {
      const cid = contentId?.replace(/^<|>$/g, "");
      if (related || (cid && mail.html?.includes(`cid:${cid}`))) {
        throw new FileError(409, "the draft has a picture inside its text, which this change would break. Nothing was changed; ask the owner to make the change in Gmail.");
      }
      const data = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
      return { filename: filename || "attachment", mimeType, base64: bytesToBase64(data) };
    });
    return { messageId, files };
  }

  /**
   * Saves the draft with another From address and reads it back, because Gmail
   * quietly puts its default in place of an address it may not send as.
   * `replaced` is the message id the draft had before, `previous` its sender.
   */
  async setFrom(draftId: string, address: string): Promise<{ draft: DraftView; replaced: string; previous: string }> {
    const { messageId: replaced, threadId, bytes } = await this.rawMessage(draftId);
    const [head, rest, previous] = withFrom(bytes, address);
    const boundary = `draft_${crypto.randomUUID()}`;
    const metadata = JSON.stringify({ id: draftId, message: { ...(threadId && { threadId }) } });
    const body = new Blob([
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: message/rfc822\r\n\r\n`,
      latin1(head),
      rest as Uint8Array<ArrayBuffer>,
      `\r\n--${boundary}--\r\n`,
    ]);
    await this.send(draftId, `${UPLOAD}/${encodeURIComponent(draftId)}?uploadType=multipart`, {
      method: "PUT",
      headers: { "content-type": `multipart/related; boundary=${boundary}` },
      body,
    });
    return { draft: await this.read(draftId), replaced, previous };
  }
}
