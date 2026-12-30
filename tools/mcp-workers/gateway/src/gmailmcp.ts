// Gmail through Google's MCP server, answering in the shapes the tools have
// always given. What the server cannot do is refused by name rather than half done:
//
//   - delete a draft, a label or a filter, or put a message in or take it out
//     of Trash or Spam by label;
//   - read a draft whole or choose its From address: draftrest.ts does those two
//     over the REST API, and nothing else may;
//   - show a draft's attachments. An update drops every attachment it is not
//     given again, so the gateway keeps copies (draftfiles.ts) and gives those;
//   - empty a field of a draft: an empty value means "keep what is there".

import type { DraftAttachment, DraftFiles } from "./draftfiles";
import { addressOf, type DraftRest, type DraftView } from "./draftrest";
import type { StagedFile } from "./files/staging";
import { enforceCap, FileError, type SinkBody } from "./files/types";
import { ApprovalPendingError, GoogleApprovalRequiredError, GoogleMcpError, type GoogleMcpClient } from "./googlemcp";
import type { MailFetch } from "./mailfetch";
import type { KeptFile } from "./vaultstore";
import { base64ByteLength, sanitizeHeaderValue, type OutgoingAttachment } from "./mime";

type Json = Record<string, unknown>;

/** Gmail said there is no such thing, or this mailbox does not have it. */
export class GmailNotFoundError extends GoogleMcpError {}

/** gmail_update_draft's remove_attachments value for "all of them, known or not". */
export const KEEP_NONE = "*";

const BODY_CHAR_CAP = 20000;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const object = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});

/** Refuses something Gmail can do and this server cannot. */
export function notOverMcp(what: string): FileError {
  return new FileError(501, `Google's MCP server cannot ${what}. Nothing was changed; it can be done in Gmail itself.`);
}

/**
 * Plain addresses out of a comma-separated list, which is all the server takes:
 * display names are dropped, not refused.
 */
export function plainAddresses(value: string): string[] {
  const entries = sanitizeHeaderValue(value).match(/(?:"(?:[^"\\]|\\.)*"|<[^>]*>|[^,"<])+/g) ?? [];
  return entries
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "")
    .map((entry) => {
      const address = (/<([^>]*)>\s*$/.exec(entry)?.[1] ?? entry).trim();
      if (!/^[^\s@<>,"]+@[^\s@<>,"]+$/.test(address)) throw new FileError(400, `"${entry}" is not an email address`);
      return address;
    });
}

/** A Message as the tools describe one: addresses with their display names, the body capped. */
function toMessage(raw: unknown, withBody: boolean) {
  const msg = object(raw);
  const names = new Map(list(msg.addressDisplayNames).map((entry) => [text(object(entry).emailAddress), text(object(entry).displayName)]));
  const named = (address: unknown) => (names.get(text(address)) ? `${names.get(text(address))} <${text(address)}>` : text(address));
  const all = (addresses: unknown) => list(addresses).map(named).join(", ");
  const base = {
    id: msg.id,
    threadId: msg.threadId,
    from: named(msg.sender),
    to: all(msg.toRecipients),
    subject: text(msg.subject),
    date: text(msg.date),
    labelIds: msg.labelIds,
    snippet: msg.snippet,
  };
  if (!withBody) return base;
  const plain = text(msg.plaintextBody);
  const body = plain || text(msg.htmlBody);
  return {
    ...base,
    cc: all(msg.ccRecipients),
    body: body.length > BODY_CHAR_CAP ? `${body.slice(0, BODY_CHAR_CAP)}\n…[truncated]` : body,
    // Google's plaintextBody can hold an HTML document.
    bodyMimeType: !body ? "" : !plain || /^\s*(<!doctype html|<html[\s>])/i.test(plain) ? "text/html" : "text/plain",
    attachments: attachmentsOf(msg),
  };
}

export interface McpAttachment {
  filename: string;
  mimeType: string;
  attachmentId: string;
}

/**
 * The gateway's own id for an attachment. Google's server makes up new ids on
 * every read of the same message, so one of its ids never matches a later read;
 * a message's files and their order do not change. The name is in the id so
 * that, if they ever did, the id would match nothing rather than another file.
 */
function attachmentId(index: number, filename: string): string {
  let hash = 0x811c9dc5; // FNV-1a
  for (const byte of new TextEncoder().encode(filename)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0;
  return `att-${index + 1}-${hash.toString(16).padStart(8, "0")}`;
}

/** The server gives no sizes. */
function attachmentsOf(msg: Json): McpAttachment[] {
  return list(msg.attachments).map((entry, index) => {
    const filename = text(object(entry).filename);
    return { filename, mimeType: text(object(entry).mimeType) || "application/octet-stream", attachmentId: attachmentId(index, filename) };
  });
}

function toDraft(raw: unknown) {
  const draft = object(raw);
  if (!text(draft.id)) {
    throw new GoogleMcpError("Gmail sent a draft without an id. If this was a change, check whether it was made before trying again.");
  }
  return {
    id: text(draft.id),
    message: { id: draft.messageId, threadId: draft.threadId },
    ...(text(draft.viewUrl) && { viewUrl: draft.viewUrl }),
  };
}

function toLabel(raw: unknown) {
  const label = object(raw);
  return { id: label.labelId, name: label.name, ...(text(label.labelType) && { type: label.labelType }) };
}

/** Google leaves out what its security filters object to; say so, or a search looks complete when it is not. */
function omitted(reply: Json): Json {
  return reply.omittedContent === undefined ? {} : { omittedContent: reply.omittedContent };
}

function draftNotFound(draftId: string): GmailNotFoundError {
  return new GmailNotFoundError(`draft "${draftId}" was not found in this mailbox. Draft ids come from gmail_list_drafts and are not message ids.`);
}

const FIXED_LABELS = ["TRASH", "SPAM"];

export interface DraftFields {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  body?: string;
  attachments?: OutgoingAttachment[];
}

function draftArgs(fields: DraftFields): Json {
  const { attachments, ...rest } = fields;
  return {
    ...rest,
    ...(attachments &&
      attachments.length > 0 && {
        attachments: attachments.map((a) => ({ filename: a.filename, mimeType: a.mimeType, content: a.base64 })),
      }),
  };
}

export class GmailMcp {
  /** `mail` fetches attachments; without it (a read-only connector) they are refused. */
  constructor(
    private client: GoogleMcpClient,
    private mail?: MailFetch,
    /** Remembers what the gateway attached to drafts; without it, any draft with attachments is refused. */
    private kept?: DraftFiles,
    /** The two draft calls Google's MCP server lacks. */
    private rest?: DraftRest,
  ) {}

  private async call(name: string, args: Json): Promise<Json> {
    try {
      return object(await this.client.callTool("gmail", name, args));
    } catch (err) {
      const plain = err instanceof GoogleMcpError && !(err instanceof ApprovalPendingError) && !(err instanceof GoogleApprovalRequiredError);
      if (plain && /not (be )?found|not_found|because it's a draft/i.test(err.message)) throw new GmailNotFoundError(err.message);
      throw err;
    }
  }

  /** The server finds threads and shows up to five messages of each. */
  async search(query: string, max: number) {
    const reply = await this.call("search_threads", { query, pageSize: max });
    const messages = list(reply.threads).flatMap((thread) => {
      const { id, messages: found } = object(thread);
      return list(found).map((msg) => ({ ...toMessage(msg, false), threadId: id }));
    });
    return {
      resultSizeEstimate: reply.resultCountEstimate,
      messages,
      ...omitted(reply),
      note: "Google's server finds whole threads and shows up to 5 messages of each, so some of these may not match the query themselves; gmail_get_thread has the rest.",
    };
  }

  async message(messageId: string) {
    return toMessage(await this.rawMessage(messageId, "FULL_CONTENT"), true);
  }

  private async rawMessage(messageId: string, messageFormat: string): Promise<Json> {
    try {
      return await this.call("get_message", { messageId, messageFormat });
    } catch (err) {
      if (!(err instanceof GmailNotFoundError)) throw err;
      throw new GmailNotFoundError(
        `message "${messageId}" was not found in this mailbox. Message ids are per-account, and a draft's message cannot be read this way: use gmail_get_draft with the draft's own id, from gmail_list_drafts.`,
      );
    }
  }

  /** What a reply needs to know about the message it answers. */
  async parent(messageId: string): Promise<{ threadId: string; subject: string }> {
    const msg = await this.rawMessage(messageId, "MINIMAL");
    return { threadId: text(msg.threadId), subject: text(msg.subject) };
  }

  async attachments(messageId: string): Promise<McpAttachment[]> {
    return attachmentsOf(await this.rawMessage(messageId, "PLAIN_TEXT"));
  }

  /** Google may hold this for the owner, as a send. */
  forward(messageId: string, to: string, forwardText: string): Promise<unknown> {
    return this.call("forward", { messageId, to: [to], forwardText });
  }

  /** One attachment, already in staging; the first of a message can take half a minute. */
  async attachment(messageId: string, attachmentId: string): Promise<{ file: StagedFile; open(): Promise<SinkBody> }> {
    const { mail } = this;
    if (!mail) throw notOverMcp("download an attachment: the gateway has to forward the message to itself, which needs write access");
    const file = await mail.attachment(this, messageId, attachmentId);
    return { file, open: async () => (await mail.open(file.id)).body };
  }

  async thread(threadId: string) {
    const reply = await this.call("get_thread", { threadId, messageFormat: "FULL_CONTENT" });
    return { id: reply.id, messages: list(reply.messages).map((msg) => ({ ...toMessage(msg, true), threadId: reply.id })) };
  }

  async labels() {
    return { labels: list((await this.call("list_labels", {})).labels).map(toLabel) };
  }

  /** With their text, since gmail_get_message cannot read a draft here. */
  async drafts(max: number) {
    const reply = await this.call("list_drafts", { pageSize: max, view: "DRAFT_VIEW_FULL" });
    const known = new Map((await this.kept?.list())?.map((row) => [row.draftId, row]));
    return {
      drafts: list(reply.drafts).map((raw) => {
        const { labelIds: _labels, snippet: _snippet, attachments: _none, id: _id, ...content } = toMessage(raw, true) as Json;
        const draft = toDraft(raw);
        const row = known.get(draft.id);
        return {
          ...draft,
          ...content,
          bcc: list(object(raw).bccRecipients).join(", "),
          ...(row && {
            [row.messageId === draft.message.id ? "attachments" : "attachmentsBeforeOutsideEdit"]: row.files.map(({ name, mimeType, size }) => ({ filename: name, mimeType, size })),
          }),
        };
      }),
      ...omitted(reply),
      note: "`attachments` are the files the gateway put on a draft that nobody changed since. Google does not list a draft's files, so any other draft may have some too: gmail_get_draft shows them.",
    };
  }

  private overRest(): DraftRest {
    if (!this.rest) throw notOverMcp("read a draft whole or choose its From address");
    return this.rest;
  }

  readDraft(draftId: string): Promise<DraftView> {
    return this.overRest().read(draftId);
  }

  /** An address Gmail does not accept is an error, and the draft keeps the sender it had. */
  async setDraftFrom(draftId: string, address: string): Promise<DraftView> {
    const { draft, previous } = await this.putFrom(draftId, address);
    if (addressOf(draft.from) === address.toLowerCase()) return draft;
    // Gmail has put its default in place of the address it refused.
    const now = previous && addressOf(draft.from) !== previous ? (await this.putFrom(draftId, previous)).draft : draft;
    throw new FileError(
      409,
      `Gmail does not let this account send as "${address}": it is probably not one of its "Send mail as" addresses. The draft's sender is ${now.from}.`,
    );
  }

  private async putFrom(draftId: string, address: string) {
    const done = await this.overRest().setFrom(draftId, address);
    // The files are the same ones, so the gateway's copies stay good.
    await this.kept?.follow(draftId, done.replaced, done.draft.message.id);
    return done;
  }

  private async sender(draftId: string): Promise<string> {
    return addressOf(text((await this.call("get_draft", { draftId, messageFormat: "MINIMAL" })).sender));
  }

  /**
   * Google's update puts the default sender back on a draft that had another.
   * The change itself is saved by now, so trouble here is a note, not an error.
   */
  private async keepSender(draftId: string, before: string): Promise<{ messageId?: string; senderNote?: string }> {
    if (!this.rest || !before) return {};
    try {
      if ((await this.sender(draftId)) === before) return {};
      const { draft } = await this.putFrom(draftId, before);
      if (addressOf(draft.from) === before) return { messageId: draft.message.id };
    } catch (err) {
      console.error("a draft's sender could not be put back", err instanceof Error ? err.name : "");
    }
    return { senderNote: `The change is saved, but the draft may no longer be from ${before}. Check it with gmail_get_draft and set it with gmail_set_draft_from.` };
  }

  /** With `from`, the sender is set once the draft exists, so a refusal there is a note: a second try would make a second draft. */
  async createDraft({ from, ...fields }: DraftFields & { replyToMessageId?: string; from?: string }) {
    if (from) this.overRest();
    const draft = toDraft(await this.call("create_draft", draftArgs(fields)));
    const kept = await this.keep(draft, fields.attachments ?? []);
    if (!from) return { ...draft, ...kept };
    try {
      if ((await this.sender(draft.id)) !== from.toLowerCase()) draft.message.id = (await this.setDraftFrom(draft.id, from)).message.id;
      return { ...draft, ...kept, from };
    } catch (err) {
      const why = err instanceof FileError || err instanceof GoogleMcpError ? ` ${err.message}` : "";
      return { ...draft, ...kept, senderNote: `The draft is saved, but not from ${from}.${why} Do not create it again; use gmail_set_draft_from.` };
    }
  }

  /** Nothing to say when it worked; a note for the caller when the next change will be refused. */
  private async keep(draft: ReturnType<typeof toDraft>, attachments: DraftAttachment[]): Promise<{ note?: string }> {
    if (!this.kept || (await this.kept.save(draft.id, text(draft.message.id), attachments)) || attachments.length === 0) return {};
    return { note: "The draft is saved, but the gateway could not keep copies of its files: to change it later, give the whole list with attachment_refs." };
  }

  /**
   * The files a draft has, each with a copy here: Google drops them on any
   * change, so they must be given again. When the draft was written or edited
   * elsewhere, the copies are taken from the draft itself first.
   */
  async draftFiles(draftId: string): Promise<KeptFile[]> {
    const row = await this.kept?.find(draftId);
    if (row) {
      const current = await this.draftMessageId(draftId);
      if (current === null) throw draftNotFound(draftId);
      if (current === row.messageId) return row.files;
    }
    if (await this.isAllBody(draftId)) return [];
    if (!this.kept || !this.rest) {
      throw new FileError(409, `draft "${draftId}" has attachments the gateway has no copy of, and Google's MCP server would drop them on any change. Nothing was changed. Give the whole list with attachment_refs.`);
    }
    const { messageId, files } = await this.rest.files(draftId);
    enforceCap(files.reduce((sum, file) => sum + base64ByteLength(file.base64), 0), "googleMcp", "the draft's attachments together");
    if (files.length === 0) return [];
    const saved = await this.kept.save(draftId, messageId, files);
    const copied = saved && (await this.kept.find(draftId));
    if (!copied) throw new FileError(503, "the draft's files could not be copied, and Google would drop them on any change. Nothing was changed; try again later.");
    return copied.files;
  }

  /** Null when Gmail has no such draft: it was sent or deleted. */
  async draftMessageId(draftId: string): Promise<string | null> {
    try {
      return text((await this.call("get_draft", { draftId, messageFormat: "MINIMAL" })).messageId);
    } catch (err) {
      if (err instanceof GmailNotFoundError) return null;
      throw err;
    }
  }

  /**
   * Whether a draft surely has no attachments: the server only shows the raw
   * message of a draft that is all body.
   */
  private async isAllBody(draftId: string): Promise<boolean> {
    try {
      return text((await this.call("get_draft", { draftId, messageFormat: "RAW" })).raw) !== "";
    } catch (err) {
      if (err instanceof GmailNotFoundError) throw draftNotFound(draftId);
      if (!(err instanceof GoogleMcpError) || err instanceof ApprovalPendingError || err instanceof GoogleApprovalRequiredError) throw err;
      return false;
    }
  }

  /** Replaces what is given and keeps the rest, except attachments: those become `keep` (from draftFiles) and the ones given. */
  async updateDraft(draftId: string, fields: DraftFields, keep: KeptFile[] = []) {
    const attachments: DraftAttachment[] = [...((await this.kept?.load(keep)) ?? []), ...(fields.attachments ?? [])];
    const sender = this.rest ? await this.sender(draftId) : "";
    const draft = toDraft(await this.call("update_draft", { draftId, ...draftArgs({ ...fields, attachments }) }));
    const kept = await this.keep(draft, attachments);
    const { messageId, senderNote } = await this.keepSender(draftId, sender);
    if (messageId) draft.message.id = messageId;
    return { ...draft, ...kept, ...(senderNote && { senderNote }) };
  }

  async modifyLabels(messageId: string, add: string[], remove: string[]) {
    if ([...add, ...remove].some((label) => FIXED_LABELS.includes(label.toUpperCase()))) {
      throw notOverMcp("move a message in or out of Trash or Spam by label");
    }
    const reply = await this.call("update_message_labels", {
      messageId,
      ...(add.length > 0 && { addLabelIds: add }),
      ...(remove.length > 0 && { removeLabelIds: remove }),
    });
    return { id: messageId, labelIds: reply.labelIds };
  }

  async createLabel(name: string) {
    return toLabel(await this.call("create_label", { displayName: name }));
  }

  async renameLabel(labelId: string, name: string) {
    return toLabel(await this.call("update_label", { labelId, displayName: name }));
  }

  async filters() {
    const filter: unknown[] = [];
    let pageToken: string | undefined;
    do {
      const reply = await this.call("list_filters", { pageSize: 50, ...(pageToken && { pageToken }) });
      filter.push(...list(reply.filters));
      const next = text(reply.nextPageToken);
      pageToken = next !== pageToken ? next : "";
    } while (pageToken);
    return { filter };
  }

  createFilter(criteria: Json, action: { add: string[]; remove: string[] }) {
    return this.call("create_filter", {
      criteria: Object.fromEntries(Object.entries(criteria).filter(([, value]) => value !== undefined)),
      action: {
        ...(action.add.length > 0 && { addLabelIds: action.add }),
        ...(action.remove.length > 0 && { removeLabelIds: action.remove }),
      },
    });
  }
}
