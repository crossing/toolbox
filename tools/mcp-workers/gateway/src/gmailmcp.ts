// Gmail through Google's MCP server, answering in the shapes the REST tools
// gave. What the server cannot do is refused by name rather than half done:
//
//   - delete a draft, a label or a filter, or put a message in or take it out
//     of Trash or Spam by label;
//   - show a draft's attachments. An update drops every attachment it is not
//     given again, so a draft that has any is only changed when told to drop
//     them all (KEEP_NONE);
//   - empty a field of a draft: an empty value means "keep what is there".

import type { StagedFile } from "./files/staging";
import { FileError, type SinkBody } from "./files/types";
import type { GoogleClient } from "./googleapi";
import { ApprovalPendingError, GoogleApprovalRequiredError, GoogleMcpError, type GoogleMcpClient } from "./googlemcp";
import type { MailFetch } from "./mailfetch";
import { sanitizeHeaderValue, type OutgoingAttachment } from "./mime";

export type GmailClient = GoogleClient | GmailMcp;

type Json = Record<string, unknown>;

/** Gmail said there is no such thing, or this mailbox does not have it. */
export class GmailNotFoundError extends GoogleMcpError {}

/** gmail_update_draft's remove_attachments value for "all of them, unseen". */
export const KEEP_NONE = "*";

const BODY_CHAR_CAP = 20000;

const text = (value: unknown): string => (typeof value === "string" ? value : "");
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const object = (value: unknown): Json => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {});

/** Refuses something REST could do and this server cannot. */
export function notOverMcp(what: string): FileError {
  return new FileError(501, `this account is reached through Google's MCP server, which cannot ${what}. Nothing was changed; it can be done in Gmail itself.`);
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
    bodyMimeType: plain ? "text/plain" : body ? "text/html" : "",
    attachments: attachmentsOf(msg),
  };
}

export interface McpAttachment {
  filename: string;
  mimeType: string;
  attachmentId: string;
}

/** The server gives no sizes. */
function attachmentsOf(msg: Json): McpAttachment[] {
  return list(msg.attachments).map((entry) => {
    const { filename, mimeType, id } = object(entry);
    return { filename: text(filename), mimeType: text(mimeType) || "application/octet-stream", attachmentId: text(id) };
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
  ) {}

  private async call(name: string, args: Json): Promise<Json> {
    try {
      return object(await this.client.callTool("gmail", name, args));
    } catch (err) {
      const plain = err instanceof GoogleMcpError && !(err instanceof ApprovalPendingError) && !(err instanceof GoogleApprovalRequiredError);
      if (plain && /not[ _]found/i.test(err.message)) throw new GmailNotFoundError(err.message);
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
        `message "${messageId}" was not found in this mailbox. Message ids are per-account, and a draft's message cannot be read this way: gmail_list_drafts shows drafts with their text.`,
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
    return {
      drafts: list(reply.drafts).map((raw) => {
        const { from: _from, labelIds: _labels, snippet: _snippet, attachments: _none, id: _id, ...content } = toMessage(raw, true) as Json;
        return { ...toDraft(raw), ...content, bcc: list(object(raw).bccRecipients).join(", ") };
      }),
      ...omitted(reply),
      note: "Google's server does not say whether a draft has attachments.",
    };
  }

  async createDraft(fields: DraftFields & { replyToMessageId?: string }) {
    return toDraft(await this.call("create_draft", draftArgs(fields)));
  }

  /**
   * Refuses unless the draft is known to have no attachments. The server only
   * shows the raw message of a draft that is all body, which is the one way it
   * tells the two apart.
   */
  async assertNoAttachments(draftId: string): Promise<void> {
    try {
      const reply = await this.call("get_draft", { draftId, messageFormat: "RAW" });
      if (text(reply.raw)) return;
    } catch (err) {
      if (err instanceof GmailNotFoundError) {
        throw new GmailNotFoundError(`draft "${draftId}" was not found in this mailbox. Draft ids come from gmail_list_drafts and are not message ids.`);
      }
      if (!(err instanceof GoogleMcpError) || err instanceof ApprovalPendingError || err instanceof GoogleApprovalRequiredError) throw err;
    }
    throw new FileError(
      409,
      `draft "${draftId}" seems to have attachments already, and Google's MCP server would drop them on any change. Nothing was changed. ` +
        `Either change it in Gmail, or call gmail_update_draft with remove_attachments ["${KEEP_NONE}"] and every file the draft should end up with.`,
    );
  }

  /** Replaces what is given and keeps the rest, except attachments: those become exactly the ones given. */
  async updateDraft(draftId: string, fields: DraftFields) {
    return toDraft(await this.call("update_draft", { draftId, ...draftArgs(fields) }));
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
