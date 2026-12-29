// Gmail tool surface, over Google's MCP server (gmailmcp.ts), with the
// gateway's `account` parameter on every tool. Read tools need only
// gmail.readonly on the linked account; write tools are registered solely for
// write-scope grants and need an account linked with write scopes.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { addressOf } from "./draftrest";
import { exportedFilename, fetchDriveAttachment } from "./drive";
import type { DriveMcp, GetDriveClient } from "./drivemcp";
import { enforceCap, FILE_CAPS, FileError, readAll } from "./files/types";
import { formatRef, parseSourceRef } from "./files/refs";
import { makeSource, partialFileContext, type FileContext } from "./files/sources";
import { transfer } from "./files/transfer";
import { KEEP_NONE, notOverMcp, plainAddresses, type DraftFields, type GmailMcp } from "./gmailmcp";
import {
  base64ByteLength,
  bytesToBase64,
  deriveReplySubject,
  INLINE_ATTACHMENT_BYTE_CAP,
  MAX_ATTACHMENTS,
  normalizeBase64,
  sanitizeHeaderValue,
  type OutgoingAttachment,
} from "./mime";
import { ACCOUNT_PARAM, READ_ONLY, run, WRITE } from "./toolutil";

const ATTACHMENT_BYTE_CAP = 1_000_000;

// Resolves (optional account label) → an authenticated client; the resolver
// also enforces service enablement, so every tool call fails closed.
export type GetClient = (account?: string) => Promise<GmailMcp>;

// ---- tool registration ----

export function registerGmailReadTools(server: McpServer, getClient: GetClient): void {
  server.registerTool(
    "gmail_search",
    {
      description:
        "Search Gmail messages with the standard Gmail query syntax (from:, to:, subject:, newer_than:, has:attachment, …). Returns message summaries. " +
        "Matches whole threads, so it also returns messages of a matching thread that do not match themselves: up to 5 per thread.",
      inputSchema: z.object({
        query: z.string().describe("Gmail search query"),
        max_results: z.number().int().min(1).max(20).optional().describe("How many threads, not messages. Default 10"),
        account: ACCOUNT_PARAM,
      }),
      annotations: READ_ONLY,
    },
    async ({ query, max_results, account }) =>
      run(async () => (await getClient(account)).search(query, max_results ?? 10)),
  );

  server.registerTool(
    "gmail_get_message",
    {
      description: "Fetch one Gmail message: headers, decoded body (text preferred), attachment list.",
      inputSchema: z.object({ message_id: z.string(), account: ACCOUNT_PARAM }),
      annotations: READ_ONLY,
    },
    async ({ message_id, account }) =>
      run(async () => (await getClient(account)).message(message_id)),
  );

  server.registerTool(
    "gmail_get_thread",
    {
      description: "Fetch a Gmail thread with every message parsed (bodies capped).",
      inputSchema: z.object({ thread_id: z.string(), account: ACCOUNT_PARAM }),
      annotations: READ_ONLY,
    },
    async ({ thread_id, account }) =>
      run(async () => (await getClient(account)).thread(thread_id)),
  );

  server.registerTool(
    "gmail_list_labels",
    {
      description: "List Gmail labels (system and user).",
      inputSchema: z.object({ account: ACCOUNT_PARAM }),
      annotations: READ_ONLY,
    },
    async ({ account }) =>
      run(async () => (await getClient(account)).labels()),
  );

  server.registerTool(
    "gmail_list_drafts",
    {
      description: "List Gmail drafts, with their text and From address. gmail_search and gmail_get_message do not cover drafts.",
      inputSchema: z.object({
        max_results: z.number().int().min(1).max(50).optional().describe("Default 20"),
        account: ACCOUNT_PARAM,
      }),
      annotations: READ_ONLY,
    },
    async ({ max_results, account }) =>
      run(async () => (await getClient(account)).drafts(max_results ?? 20)),
  );

  server.registerTool(
    "gmail_get_draft",
    {
      description:
        "Read one Gmail draft as it is now, edits made in Gmail included: From, recipients, subject, body, and the names and sizes of its attachments (not their bytes).",
      inputSchema: z.object({
        draft_id: z.string().describe("Draft id from gmail_list_drafts (not the message id)"),
        account: ACCOUNT_PARAM,
      }),
      annotations: READ_ONLY,
    },
    async ({ draft_id, account }) => run(async () => (await getClient(account)).readDraft(draft_id)),
  );

  server.registerTool(
    "gmail_get_attachment",
    {
      description:
        "Download one attachment (find message_id and attachment_id via gmail_get_message). Returns base64 data; capped at ~1MB. Google's MCP server cannot download attachments, so the gateway has the message mailed to itself: the first attachment of a message can take half a minute, and may need the owner's approval.",
      inputSchema: z.object({ message_id: z.string(), attachment_id: z.string(), account: ACCOUNT_PARAM }),
      annotations: READ_ONLY,
    },
    async ({ message_id, attachment_id, account }) =>
      run(async () => {
        const { file, open } = await (await getClient(account)).attachment(message_id, attachment_id);
        if (file.size > ATTACHMENT_BYTE_CAP) {
          throw new FileError(413, `attachment is ${file.size} bytes; cap is ${ATTACHMENT_BYTE_CAP}. File it with file_transfer instead.`);
        }
        return { size: file.size, base64: bytesToBase64(await readAll(await open(), "gmailAttachmentRead", `"${file.name}"`)) };
      }),
  );
}

// ---- outgoing attachments, shared by create and update ----

const INLINE_ATTACHMENTS = z.array(
  z.object({
    filename: z.string().describe("Name the recipient sees; non-ASCII is fine"),
    mime_type: z.string().describe("e.g. application/pdf"),
    base64: z.string().describe("File contents, base64-encoded (about 5 MB max, but see the description)"),
  }),
);

const DRIVE_ATTACHMENTS = z.array(
  z.object({
    file_id: z.string().describe("Drive file id, from drive_search"),
    filename: z.string().optional().describe("Override the name the recipient sees"),
    export_mime_type: z
      .string()
      .optional()
      .describe("Export format for Google-native files; defaults to PDF for Docs/Slides, xlsx for Sheets"),
  }),
);

const ATTACHMENT_REFS = z
  .array(
    z.object({
      ref: z
        .string()
        .describe("transit:<id>, drive:<fileId>, gmail:<messageId>/<attachmentId>, wa:<chatJid>/<messageId> or freeagent:attachment/<id>; ?account=<label> on drive: and gmail:"),
      filename: z.string().optional().describe("Override the name the recipient sees"),
      export_mime_type: z.string().optional().describe("Export format for Google-native files; defaults to PDF for Docs/Slides, xlsx for Sheets"),
    }),
  )
  .min(1);

type AttachmentRef = z.infer<typeof ATTACHMENT_REFS>[number];
type InlineAttachment = z.infer<typeof INLINE_ATTACHMENTS>[number];
type DriveAttachment = z.infer<typeof DRIVE_ATTACHMENTS>[number];

/**
 * Validates inline attachments and fetches Drive ones, in that order, each
 * Drive fetch capped at what is left of `budget`. The caller checks the total
 * against its own ceiling, which differs between a new draft and an old one.
 */
async function buildAttachments(
  inline: InlineAttachment[],
  fromDrive: DriveAttachment[],
  opts: { getDrive: () => Promise<DriveMcp>; driveAccount?: string; budget: number; driveParam: string },
): Promise<{ built: OutgoingAttachment[]; totalBytes: number }> {
  const built: OutgoingAttachment[] = [];
  let totalBytes = 0;
  for (const item of inline) {
    let base64: string;
    try {
      base64 = normalizeBase64(item.base64);
    } catch {
      throw new FileError(400, `attachment "${item.filename}" is not valid base64`);
    }
    const bytes = base64ByteLength(base64);
    if (bytes > INLINE_ATTACHMENT_BYTE_CAP) {
      throw new FileError(
        413,
        `"${item.filename}" is ${bytes} bytes; inline attachments cap at ${INLINE_ATTACHMENT_BYTE_CAP}. ` +
          `Put it in Drive and use ${opts.driveParam} instead.`,
      );
    }
    totalBytes += bytes;
    built.push({ filename: item.filename, mimeType: item.mime_type, base64 });
  }
  if (fromDrive.length > 0) {
    // Resolved lazily: a gateway with Drive switched off keeps a working
    // draft tool and only fails on this path.
    const drive = await opts.getDrive();
    const accountHint = opts.driveAccount ? `the "${opts.driveAccount}" Drive account` : "the default Drive account";
    for (const item of fromDrive) {
      const fetched = await fetchDriveAttachment(drive, item.file_id, {
        accountHint,
        filename: item.filename,
        exportMimeType: item.export_mime_type,
        // What is left of the budget after everything attached so far,
        // never negative — a spent budget must read as "0 bytes left"
        // rather than as a nonsense cap in the refusal message.
        byteCap: Math.max(0, opts.budget - totalBytes),
      });
      totalBytes += fetched.bytes;
      built.push({ filename: fetched.filename, mimeType: fetched.mimeType, base64: fetched.base64 });
    }
  }
  return { built, totalBytes };
}

/** Fetches files by ref, one after another, within what is left of `budget`. Nothing has been written when one fails. */
async function buildFromRefs(items: AttachmentRef[], files: FileContext, budget: number) {
  const built: OutgoingAttachment[] = [];
  let totalBytes = 0;
  // All of them first: a typo in the last ref should not cost the other downloads.
  const parsed = items.map((item) => ({ ...item, source: parseSourceRef(item.ref) }));
  for (const item of parsed) {
    const source = makeSource(item.source, files, {
      cap: "googleMcp",
      ...(item.export_mime_type !== undefined && { exportMimeType: item.export_mime_type }),
    });
    const { name, size } = await source.stat();
    if (totalBytes + size > budget) {
      // A WhatsApp stat holds the bridge's stream.
      await source.dispose?.().catch(() => {});
      throw new FileError(413, `"${name}" is ${size} bytes, and ${Math.max(0, budget - totalBytes)} of the draft's ${ATTACHMENT_BUDGET} are left. Send a Drive link instead.`);
    }
    const { meta, body } = await source.open();
    const bytes = await readAll(body, "googleMcp", `"${name}"`);
    totalBytes += bytes.byteLength;
    const named = item.filename ?? meta.name;
    built.push({
      filename: meta.exportedFrom !== undefined ? exportedFilename(named, meta.mimeType) : named,
      mimeType: meta.mimeType,
      base64: bytesToBase64(bytes),
    });
  }
  return { built, totalBytes, refs: parsed.map((item) => formatRef(item.source)) };
}

// ---- drafts ----

/** Attachments travel inside one JSON message, so the server's bound applies as well as Gmail's. */
const ATTACHMENT_BUDGET = FILE_CAPS.googleMcp;

/** Two lists in one call would leave it unclear which of them is the whole one. */
function checkRefs(refs: AttachmentRef[] | undefined, others: number): void {
  if (!refs) return;
  if (others > 0) throw new FileError(400, "attachment_refs is the draft's whole list, so it cannot be combined with the other attachment parameters. Nothing was changed.");
  if (refs.length > MAX_ATTACHMENTS) throw new FileError(400, `at most ${MAX_ATTACHMENTS} attachments per draft`);
}

type BuildAttachments = (budget: number) => Promise<Awaited<ReturnType<typeof buildAttachments>> & { refs?: string[] }>;

async function attachmentsFor(build: BuildAttachments, keep: { size: number }[] = []) {
  const kept = keep.reduce((sum, file) => sum + file.size, 0);
  const { built, totalBytes, refs } = await build(Math.max(0, ATTACHMENT_BUDGET - kept));
  enforceCap(kept + totalBytes, "googleMcp", "the attachments together");
  if (keep.length + built.length > MAX_ATTACHMENTS) throw new FileError(400, `at most ${MAX_ATTACHMENTS} attachments per draft`);
  return { built, totalBytes, shown: built.map((a, i) => ({ filename: a.filename, mimeType: a.mimeType, ...(refs?.[i] && { ref: refs[i] }) })) };
}

async function createDraft(
  client: GmailMcp,
  opts: { fields: DraftFields; threadId?: string; replyTo?: string; attachments: BuildAttachments },
) {
  const { fields, threadId, replyTo } = opts;
  if (threadId && !replyTo) {
    throw new FileError(400, "Gmail's MCP server files a draft in a thread only as a reply: pass in_reply_to_message_id");
  }
  if (replyTo) {
    const parent = await client.parent(replyTo);
    if (threadId && parent.threadId && threadId !== parent.threadId) {
      throw new FileError(400, `thread_id "${threadId}" is not the thread of in_reply_to_message_id "${replyTo}" (that message is in thread "${parent.threadId}"). Pass one or the other.`);
    }
    fields.subject ??= deriveReplySubject(parent.subject);
  }
  if (fields.subject === undefined) throw new FileError(400, "subject is required unless in_reply_to_message_id is given");
  const { built, totalBytes, shown } = await attachmentsFor(opts.attachments);
  const draft = await client.createDraft({ ...fields, attachments: built, ...(replyTo && { replyToMessageId: replyTo }) });
  return { ...draft, threadId: draft.message.threadId, attachments: shown, attachmentBytes: totalBytes };
}

async function updateDraft(
  client: GmailMcp,
  draftId: string,
  opts: {
    fields: { to?: string; cc?: string; bcc?: string; subject?: string; body?: string };
    remove: string[];
    /** `attachments` is all the draft should have. */
    replace: boolean;
    /** The owner says a draft edited elsewhere still has the files the gateway gave it. */
    confirmed: boolean;
    attachments: BuildAttachments;
  },
) {
  const given = Object.entries(opts.fields).filter(([, value]) => value !== undefined) as [keyof typeof opts.fields, string][];
  const emptied = given.filter(([, value]) => value.trim() === "").map(([name]) => name);
  // The server reads an empty value as "leave it", so this would report a change it did not make.
  if (emptied.length > 0) throw notOverMcp(`empty a draft's ${emptied.join(" or ")}`);
  const dropAll = opts.remove.length === 1 && opts.remove[0] === KEEP_NONE;
  const replaceAll = dropAll || opts.replace;
  const fields: DraftFields = Object.fromEntries(
    given.map(([name, value]) => [name, name === "subject" || name === "body" ? value : plainAddresses(value)]),
  );
  const known = replaceAll ? [] : await client.draftFiles(draftId, opts.confirmed);
  const missing = dropAll ? [] : opts.remove.filter((name) => !known.some((file) => file.name === name));
  if (missing.length > 0) {
    const has = known.map((file) => `"${file.name}"`).join(", ") || "none";
    throw new FileError(404, `the draft has no attachment "${missing[0]}" (known: ${has}). Nothing was changed.`);
  }
  const keep = known.filter((file) => !opts.remove.includes(file.name));
  const { built, shown } = await attachmentsFor(opts.attachments, keep);
  const draft = await client.updateDraft(draftId, { ...fields, attachments: built }, keep);
  return {
    ...draft,
    threadId: draft.message.threadId,
    updated: given.map(([name]) => name),
    attachments: [...keep.map((file) => ({ filename: file.name, mimeType: file.mimeType })), ...shown],
  };
}

export function registerGmailWriteTools(
  server: McpServer,
  getClient: GetClient,
  getDriveClient: GetDriveClient,
  /** What attachment_refs resolve through. */
  files: FileContext,
): void {
  server.registerTool(
    "gmail_create_draft",
    {
      description:
        "Create a Gmail draft, optionally as a reply inside an existing thread and optionally with attachments. Never sends — drafts are reviewed and sent by the human.\n\n" +
        "REPLIES: pass in_reply_to_message_id (from gmail_search or gmail_get_message) and Google threads the draft and adds the quoted original below your text, so do not quote it yourself. Leave `subject` out on a reply — Gmail only threads when the subject matches the parent's, so the default 'Re: <parent subject>' is the one that works.\n\n" +
        "ATTACHMENTS, three ways. `attachment_refs` takes files by ref from anywhere the gateway reaches (staged uploads, Drive, other mails, WhatsApp, FreeAgent). `drive_attachments` is the same for Drive ids alone: give it Drive file ids and the gateway fetches the bytes with the Drive account's credentials and attaches them with the mail account's, so nothing passes through this conversation — no context cost, and files far larger than you could paste. Google Docs/Sheets/Slides are exported automatically (PDF, xlsx). `attachments` takes base64 inline and is for bytes you hold right here and nowhere else; it costs roughly 0.7 tokens per byte to send, so anything past a few hundred KB belongs in Drive first (drive_create_file) and then in drive_attachments. Attachments come to 10 MB at most; send a Drive link for anything larger.",
      inputSchema: z.object({
        to: z.string().describe("Comma-separated recipients"),
        cc: z.string().optional(),
        bcc: z.string().optional(),
        subject: z
          .string()
          .optional()
          .describe("Required unless in_reply_to_message_id is given, where it defaults to 'Re: <parent subject>'"),
        body: z.string(),
        thread_id: z
          .string()
          .optional()
          .describe("Only with in_reply_to_message_id, as a check that the message is in this thread"),
        in_reply_to_message_id: z
          .string()
          .optional()
          .describe("Message id being replied to; its thread and subject are used"),
        attachments: INLINE_ATTACHMENTS
          .optional()
          .describe("Files whose bytes you already hold. Prefer drive_attachments for anything sizeable."),
        drive_attachments: DRIVE_ATTACHMENTS
          .optional()
          .describe("Drive files to attach server-side, without their bytes entering this conversation"),
        attachment_refs: ATTACHMENT_REFS.optional().describe("Files to attach, by ref. Not together with attachments or drive_attachments"),
        account: ACCOUNT_PARAM,
        drive_account: ACCOUNT_PARAM,
      }),
      annotations: WRITE,
    },
    async ({
      to,
      cc,
      bcc,
      subject,
      body,
      thread_id,
      in_reply_to_message_id,
      attachments,
      drive_attachments,
      attachment_refs,
      account,
      drive_account,
    }) =>
      run(async () => {
        const client = await getClient(account);
        const inline = attachments ?? [];
        const fromDrive = drive_attachments ?? [];
        checkRefs(attachment_refs, inline.length + fromDrive.length);
        if (inline.length + fromDrive.length > MAX_ATTACHMENTS) {
          throw new FileError(400, `at most ${MAX_ATTACHMENTS} attachments per draft`);
        }
        return createDraft(client, {
          fields: { to: plainAddresses(to), ...(cc && { cc: plainAddresses(cc) }), ...(bcc && { bcc: plainAddresses(bcc) }), subject, body },
          threadId: thread_id,
          replyTo: in_reply_to_message_id,
          attachments: (budget) =>
            attachment_refs
              ? buildFromRefs(attachment_refs, files, budget)
              : buildAttachments(inline, fromDrive, {
                  getDrive: () => getDriveClient(drive_account),
                  driveAccount: drive_account,
                  budget,
                  driveParam: "drive_attachments",
                }),
        });
      }),
  );

  server.registerTool(
    "gmail_attach_drive_file",
    {
      description:
        "Deprecated: prefer file_transfer (from drive:<file_id> to gmail:draft/<draft_id>). " +
        "Attach a Drive file to a draft that already exists, without the bytes passing through this conversation — the gateway fetches the file with the Drive account's credentials and attaches it with the mail account's. The exact inverse of drive_save_gmail_attachment. Google Docs/Sheets/Slides are exported on the way out (PDF, xlsx). The draft keeps the files the gateway attached before; one that may hold others is refused. Find draft_id with gmail_list_drafts, file_id with drive_search. To create a draft and attach in one step, use gmail_create_draft's drive_attachments instead. Never sends.",
      inputSchema: z.object({
        draft_id: z.string().describe("Draft id from gmail_list_drafts (not the message id)"),
        file_id: z.string().describe("Drive file id, from drive_search"),
        filename: z.string().optional().describe("Override the name the recipient sees"),
        export_mime_type: z
          .string()
          .optional()
          .describe("Export format for Google-native files; defaults to PDF for Docs/Slides, xlsx for Sheets"),
        account: ACCOUNT_PARAM,
        drive_account: ACCOUNT_PARAM,
      }),
      annotations: WRITE,
    },
    async ({ draft_id, file_id, filename, export_mime_type, account, drive_account }) =>
      run(async () => {
        // A thin delegation to the file layer, which refuses on the draft or the
        // size before the Drive download starts.
        const moved = await transfer(
          { kind: "drive", fileId: file_id, ...(drive_account !== undefined && { account: drive_account }) },
          { kind: "gmail-draft", draftId: draft_id, ...(account !== undefined && { account }) },
          partialFileContext({ gmail: getClient, drive: getDriveClient }),
          {
            ...(filename !== undefined && { name: filename }),
            ...(export_mime_type !== undefined && { exportMimeType: export_mime_type }),
          },
        );
        return {
          ...((moved.result ?? {}) as Record<string, unknown>),
          attached: { filename: moved.name, mimeType: moved.mimeType, bytes: moved.size },
        };
      }),
  );

  server.registerTool(
    "gmail_update_draft",
    {
      description:
        "Amend a draft that already exists — recipients, subject, body, and attachments added or removed — in place, keeping the same draft id. Never sends.\n\n" +
        "Only what you pass changes, but a field cannot be emptied. `body` replaces the whole body with plain text, including an HTML body written in the Gmail UI, so read the draft first (gmail_list_drafts) and send the full revised text, not a diff. Changing the subject of a reply can stop Gmail threading it.\n\n" +
        "ATTACHMENTS stay as they are unless you change them: the gateway keeps copies of the files it attached for as long as the draft exists, and gives them to Google again with each change. Remove by name with `remove_attachments`, add with `add_drive_attachments` (Drive files, relayed server-side), `add_attachments` (base64, for bytes you hold only here) or file_transfer to gmail:draft/<draft_id>. `attachment_refs` instead replaces the whole list with files from anywhere the gateway reaches. 10 MB at most in all. A draft that may hold files the gateway does not know, because it was edited or written in Gmail, is refused: ask the owner, never guess.\n\n" +
        "Find draft_id with gmail_list_drafts.",
      inputSchema: z.object({
        draft_id: z.string().describe("Draft id from gmail_list_drafts (not the message id)"),
        to: z.string().optional().describe("Comma-separated recipients; replaces the current To"),
        cc: z.string().optional().describe("Replaces the current Cc"),
        bcc: z.string().optional().describe("Replaces the current Bcc"),
        subject: z.string().optional(),
        body: z.string().optional().describe("New plain-text body; replaces the current one in full"),
        remove_attachments: z
          .array(z.string())
          .optional()
          .describe('Names to remove, as gmail_list_drafts shows them (every file of that name goes); ["*"] drops them all, known or not'),
        add_attachments: INLINE_ATTACHMENTS.optional().describe(
          "Files whose bytes you already hold. Prefer add_drive_attachments for anything sizeable.",
        ),
        add_drive_attachments: DRIVE_ATTACHMENTS.optional().describe(
          "Drive files to attach server-side, without their bytes entering this conversation",
        ),
        attachment_refs: ATTACHMENT_REFS.optional().describe(
          "The draft's whole attachment list, by ref: replaces everything it has. Not together with the add_ or remove_ parameters",
        ),
        attachments_confirmed: z
          .boolean()
          .optional()
          .describe("Only after a refusal said to ask, and the owner answered that the draft still has exactly the files named there"),
        account: ACCOUNT_PARAM,
        drive_account: ACCOUNT_PARAM,
      }),
      annotations: WRITE,
    },
    async ({
      draft_id,
      to,
      cc,
      bcc,
      subject,
      body,
      remove_attachments,
      add_attachments,
      add_drive_attachments,
      attachment_refs,
      attachments_confirmed,
      account,
      drive_account,
    }) =>
      run(async () => {
        if (to !== undefined && sanitizeHeaderValue(to) === "") {
          throw new FileError(400, "to cannot be empty; a draft needs a recipient");
        }
        const toRemove = remove_attachments ?? [];
        const inline = add_attachments ?? [];
        const fromDrive = add_drive_attachments ?? [];
        if ([to, cc, bcc, subject, body].every((value) => value === undefined) && toRemove.length + inline.length + fromDrive.length === 0 && !attachment_refs) {
          throw new FileError(
            400,
            "nothing to change: pass at least one of to, cc, bcc, subject, body, remove_attachments, add_attachments, add_drive_attachments, attachment_refs",
          );
        }
        checkRefs(attachment_refs, toRemove.length + inline.length + fromDrive.length);
        if (inline.length + fromDrive.length > MAX_ATTACHMENTS) {
          throw new FileError(400, `at most ${MAX_ATTACHMENTS} attachments per call`);
        }

        const client = await getClient(account);
        return updateDraft(client, draft_id, {
          fields: { to, cc, bcc, subject, body },
          remove: toRemove,
          replace: attachment_refs !== undefined,
          confirmed: attachments_confirmed === true,
          attachments: (budget) =>
            attachment_refs
              ? buildFromRefs(attachment_refs, files, budget)
              : buildAttachments(inline, fromDrive, {
                  getDrive: () => getDriveClient(drive_account),
                  driveAccount: drive_account,
                  budget,
                  driveParam: "add_drive_attachments",
                }),
        });
      }),
  );

  server.registerTool(
    "gmail_set_draft_from",
    {
      description:
        "Choose the address a draft will be sent from. Changes nothing else about the draft and never sends. " +
        "The address must be the account's own or one of its \"Send mail as\" addresses in Gmail. A new draft starts with Gmail's default address. " +
        "Do this last: another change to the draft can put the default back, so check `from` with gmail_get_draft.",
      inputSchema: z.object({
        draft_id: z.string().describe("Draft id from gmail_list_drafts (not the message id)"),
        from: z.string().describe("The address alone, without a name"),
        account: ACCOUNT_PARAM,
      }),
      annotations: WRITE,
    },
    async ({ draft_id, from, account }) =>
      run(async () => {
        const [address, ...more] = plainAddresses(from);
        if (!address || more.length > 0) throw new FileError(400, "from takes exactly one address");
        const draft = await (await getClient(account)).setDraftFrom(draft_id, address);
        if (addressOf(draft.from) !== address.toLowerCase()) {
          throw new FileError(
            409,
            `Gmail kept "${draft.from}" as the sender: "${address}" is probably not one of this account's "Send mail as" addresses. The rest of the draft is as it was.`,
          );
        }
        const { body: _body, ...rest } = draft;
        return rest;
      }),
  );

  server.registerTool(
    "gmail_modify_labels",
    {
      description: "Add/remove labels on a message (archive = remove INBOX, mark read = remove UNREAD). TRASH and SPAM cannot be set this way.",
      inputSchema: z.object({
        message_id: z.string(),
        add_label_ids: z.array(z.string()).optional(),
        remove_label_ids: z.array(z.string()).optional(),
        account: ACCOUNT_PARAM,
      }),
      annotations: WRITE,
    },
    async ({ message_id, add_label_ids, remove_label_ids, account }) =>
      run(async () => {
        const client = await getClient(account);
        return client.modifyLabels(message_id, add_label_ids ?? [], remove_label_ids ?? []);
      }),
  );

  server.registerTool(
    "gmail_create_label",
    {
      description: "Create a Gmail label.",
      inputSchema: z.object({ name: z.string(), account: ACCOUNT_PARAM }),
      annotations: WRITE,
    },
    async ({ name, account }) =>
      run(async () => (await getClient(account)).createLabel(name)),
  );

  server.registerTool(
    "gmail_update_label",
    {
      description: "Rename a Gmail label.",
      inputSchema: z.object({ label_id: z.string(), name: z.string(), account: ACCOUNT_PARAM }),
      annotations: WRITE,
    },
    async ({ label_id, name, account }) =>
      run(async () => (await getClient(account)).renameLabel(label_id, name)),
  );

  server.registerTool(
    "gmail_list_filters",
    {
      // Registered with the write tools because it needs settings.basic,
      // which only write-scope links request.
      description: "List Gmail filters.",
      inputSchema: z.object({ account: ACCOUNT_PARAM }),
      annotations: READ_ONLY,
    },
    async ({ account }) =>
      run(async () => (await getClient(account)).filters()),
  );

  server.registerTool(
    "gmail_create_filter",
    {
      description:
        "Create a Gmail filter. Criteria: any of from/to/subject/query. Actions: add/remove label ids (e.g. remove INBOX to archive).",
      inputSchema: z.object({
        from: z.string().optional(),
        to: z.string().optional(),
        subject: z.string().optional(),
        query: z.string().optional().describe("Gmail search-syntax criteria"),
        add_label_ids: z.array(z.string()).optional(),
        remove_label_ids: z.array(z.string()).optional(),
        account: ACCOUNT_PARAM,
      }),
      annotations: WRITE,
    },
    async ({ from, to, subject, query, add_label_ids, remove_label_ids, account }) =>
      run(async () => {
        const client = await getClient(account);
        const criteria = { from, to, subject, query };
        return client.createFilter(criteria, { add: add_label_ids ?? [], remove: remove_label_ids ?? [] });
      }),
  );
}
