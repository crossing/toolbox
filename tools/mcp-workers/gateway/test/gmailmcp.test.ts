// Gmail over Google's MCP server. What matters most is what it must not do:
// drop a draft's attachments, or report a change the server ignored.
//
// GOOGLE_TOOLS is the argument list Google's server published on 2026-12-26;
// the fake server below refuses anything else.

import { describe, expect, it } from "vitest";
import { transfer } from "../src/files/transfer";
import { parseSourceRef } from "../src/files/refs";
import { makeSource } from "../src/files/sources";
import { FILE_CAPS } from "../src/files/types";
import { registerGmailReadTools, registerGmailWriteTools } from "../src/gmail";
import { GmailMcp, plainAddresses } from "../src/gmailmcp";
import { ApprovalPendingError, GoogleMcpError } from "../src/googlemcp";
import type { DriveMcp } from "../src/drivemcp";
import { bytes, driveServer, fakeContext } from "./files-fake";

type Args = Record<string, unknown>;

const GOOGLE_TOOLS: Record<string, { required: string[]; properties: string[] }> = {
  create_draft: { required: [], properties: ["attachments","bcc","body","cc","htmlBody","includeSignature","replyToMessageId","subject","to"] },
  update_draft: { required: ["draftId"], properties: ["attachments","bcc","body","cc","draftId","htmlBody","subject","to"] },
  forward: { required: ["messageId"], properties: ["attachments","bcc","cc","forwardText","htmlBody","includeSignature","messageId","to"] },
  list_drafts: { required: [], properties: ["pageSize","pageToken","query","view"] },
  get_draft: { required: ["draftId"], properties: ["draftId","messageFormat"] },
  get_thread: { required: ["threadId"], properties: ["messageFormat","threadId"] },
  get_message: { required: ["messageId"], properties: ["messageFormat","messageId"] },
  search_threads: { required: [], properties: ["includeTrash","pageSize","pageToken","query","view"] },
  list_labels: { required: [], properties: [] },
  update_message_labels: { required: ["messageId"], properties: ["addLabelIds","messageId","removeLabelIds"] },
  create_label: { required: ["displayName"], properties: ["autoCreateParentLabels","color","colorPreset","displayName","labelListVisibility","messageListVisibility"] },
  create_filter: { required: ["criteria","action"], properties: ["action","criteria"] },
  update_label: { required: ["labelId"], properties: ["color","colorPreset","displayName","labelId","labelListVisibility","messageListVisibility"] },
  list_filters: { required: [], properties: ["pageSize","pageToken"] },
};

const MESSAGE = {
  id: "FAKE-m1",
  threadId: "FAKE-t1",
  sender: "ann@example.test",
  toRecipients: ["owner@example.test", "bo@example.test"],
  ccRecipients: ["cy@example.test"],
  addressDisplayNames: [{ emailAddress: "ann@example.test", displayName: "Ann" }],
  subject: "Contract",
  date: "2027-03-04T10:00:00Z",
  labelIds: ["INBOX"],
  snippet: "See",
  plaintextBody: "See attached",
  htmlBody: "<p>See attached</p>",
  attachments: [{ id: "FAKE-a1", filename: "c.pdf", mimeType: "application/pdf", partId: "1" }],
};
const DRAFT = { id: "FAKE-d1", messageId: "FAKE-dm1", threadId: "FAKE-t1", viewUrl: "https://mail.example.test/d1" };
const refuse = (message: string) => (): never => {
  throw new GoogleMcpError(message);
};

function server(override: Record<string, (args: Args) => unknown> = {}, drive?: DriveMcp, files = fakeContext({ ...(drive && { drive }) })) {
  const calls: { name: string; args: Args }[] = [];
  const tools: Record<string, (args: Args) => unknown> = {
    get_message: () => MESSAGE,
    get_draft: () => ({ ...DRAFT, raw: "RnJvbTog" }),
    create_draft: () => DRAFT,
    update_draft: () => DRAFT,
    ...override,
  };
  const gmail = new GmailMcp({
    async callTool(service: string, name: string, args: Args) {
      expect(service).toBe("gmail");
      const known = GOOGLE_TOOLS[name];
      if (!known) throw new Error(`Google has no tool ${name}`);
      expect(known.properties).toEqual(expect.arrayContaining(Object.keys(args)));
      expect(Object.keys(args)).toEqual(expect.arrayContaining(known.required));
      calls.push({ name, args });
      return (tools[name] ?? (() => ({})))(args);
    },
  } as never);
  type Handler = (args: Args) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  const handlers = new Map<string, Handler>();
  const register = { registerTool: (name: string, _config: unknown, handler: Handler) => handlers.set(name, handler) };
  registerGmailReadTools(register as never, async () => gmail);
  registerGmailWriteTools(register as never, async () => gmail, async () => drive ?? refuse("no Drive here")(), files);
  const call = async (name: string, args: Args) => {
    const result = await handlers.get(name)!(args);
    const text = result.content[0]!.text;
    return { isError: result.isError === true, text, body: result.isError ? undefined : JSON.parse(text) };
  };
  const sent = (name: string) => calls.filter((c) => c.name === name).map((c) => c.args);
  return { gmail, calls, call, sent };
}

describe("plainAddresses", () => {
  it.each([
    ["a@example.test", ["a@example.test"]],
    ["a@example.test, b@example.test", ["a@example.test", "b@example.test"]],
    ["Ann <a@example.test>, b@example.test,", ["a@example.test", "b@example.test"]],
    ['"Doe, Ann" <a@example.test>', ["a@example.test"]],
    ["Björn <b@example.test>", ["b@example.test"]],
  ])("%s", (list, addresses) => expect(plainAddresses(list)).toEqual(addresses));

  it.each(["Ann", "Ann <>", "a@example.test b@example.test", "<a@example.test> Ann"])("refuses %s", (list) =>
    expect(() => plainAddresses(list)).toThrow(/not an email address/),
  );
});

describe("reading", () => {
  it("a message has the fields the tool has always returned", async () => {
    const { body } = await server().call("gmail_get_message", { message_id: "FAKE-m1" });
    expect(body).toEqual({
      id: "FAKE-m1",
      threadId: "FAKE-t1",
      from: "Ann <ann@example.test>",
      to: "owner@example.test, bo@example.test",
      cc: "cy@example.test",
      subject: "Contract",
      date: "2027-03-04T10:00:00Z",
      labelIds: ["INBOX"],
      snippet: "See",
      body: "See attached",
      bodyMimeType: "text/plain",
      attachments: [{ filename: "c.pdf", mimeType: "application/pdf", attachmentId: expect.stringMatching(/^att-1-[0-9a-f]{8}$/) }],
    });
  });

  it("an attachment keeps its id from read to read, though Google's changes", async () => {
    let reads = 0;
    let names = ["invoice.pdf", "receipt.pdf", "receipt.pdf"];
    const read = () => ({ ...MESSAGE, attachments: names.map((filename, i) => ({ id: `FAKE-${++reads}-${i}`, filename, mimeType: "application/pdf" })) });
    const google = server({ get_message: read, get_thread: () => ({ id: "FAKE-t1", messages: [read()] }) });
    const ids = (message: { attachments: { attachmentId: string }[] }) => message.attachments.map((a) => a.attachmentId);
    const first = ids((await google.call("gmail_get_message", { message_id: "FAKE-m1" })).body);
    expect(new Set(first).size).toBe(3);
    expect(ids((await google.call("gmail_get_thread", { thread_id: "FAKE-t1" })).body.messages[0])).toEqual(first);
    // What a gmail: ref is matched against when the file is fetched.
    expect(ids({ attachments: await google.gmail.attachments("FAKE-m1") })).toEqual(first);
    expect(() => parseSourceRef(`gmail:FAKE-m1/${first[0]}`)).not.toThrow();
    // Were the files ever listed differently, an old id must not name another one.
    names = ["receipt.pdf", "invoice.pdf"];
    expect(ids({ attachments: await google.gmail.attachments("FAKE-m1") })).not.toContain(first[0]);
  });

  it("falls back to an HTML body, and cuts a long one", async () => {
    const { plaintextBody: _plain, ...htmlOnly } = MESSAGE;
    const google = server({ get_message: () => ({ ...htmlOnly, htmlBody: "x".repeat(30_000) }) });
    const { body } = await google.call("gmail_get_message", { message_id: "FAKE-m1" });
    expect(body.bodyMimeType).toBe("text/html");
    expect(body.body).toMatch(/^x{20000}\n…\[truncated\]$/);
  });

  it("calls a body HTML when Google hands HTML over as plain text", async () => {
    for (const [plaintextBody, type] of [["\n<!DOCTYPE html><html>x</html>", "text/html"], ["Use <html> tags", "text/plain"]]) {
      const { body } = await server({ get_message: () => ({ ...MESSAGE, plaintextBody }) }).call("gmail_get_message", { message_id: "FAKE-m1" });
      expect(body).toMatchObject({ body: plaintextBody, bodyMimeType: type });
    }
  });

  it("search lists messages thread by thread, and passes on what Google left out", async () => {
    const omittedContent = { omittedReasonCounts: [{ reason: "EXTERNAL", omittedCount: 2 }] };
    const google = server({ search_threads: () => ({ threads: [{ id: "FAKE-t1", messages: [MESSAGE, { ...MESSAGE, id: "FAKE-m2" }] }], resultCountEstimate: 1, omittedContent }) });
    const { body } = await google.call("gmail_search", { query: "from:ann", max_results: 5 });
    expect(body.messages.map((m: { id: string; threadId: string }) => [m.id, m.threadId])).toEqual([["FAKE-m1", "FAKE-t1"], ["FAKE-m2", "FAKE-t1"]]);
    expect(body).toMatchObject({ resultSizeEstimate: 1, omittedContent });
    expect(google.sent("search_threads")).toEqual([{ query: "from:ann", pageSize: 5 }]);
  });

  it("nothing found is an empty list, not an error", async () => {
    const google = server();
    expect((await google.call("gmail_search", { query: "x" })).body.messages).toEqual([]);
    expect((await google.call("gmail_list_labels", {})).body).toEqual({ labels: [] });
    expect((await google.call("gmail_list_drafts", {})).body.drafts).toEqual([]);
    expect((await google.call("gmail_list_filters", {})).body).toEqual({ filter: [] });
  });

  it("drafts come with their text, and point the way when read as messages", async () => {
    const google = server({
      list_drafts: () => ({ drafts: [{ ...DRAFT, toRecipients: ["a@example.test"], subject: "S", plaintextBody: "B" }] }),
      get_message: refuse("Gmail: I can't use this email message because it's a draft."),
    });
    const { body } = await google.call("gmail_list_drafts", {});
    expect(body.drafts[0]).toMatchObject({ id: "FAKE-d1", message: { id: "FAKE-dm1", threadId: "FAKE-t1" }, to: "a@example.test", subject: "S", body: "B" });
    expect((await google.call("gmail_get_message", { message_id: "FAKE-dm1" })).text).toContain("gmail_get_draft");
  });

  it("reads every page of filters", async () => {
    const google = server({ list_filters: (args) => (args.pageToken ? { filters: [{ id: "2" }] } : { filters: [{ id: "1" }], nextPageToken: "p" }) });
    expect((await google.call("gmail_list_filters", {})).body).toEqual({ filter: [{ id: "1" }, { id: "2" }] });
  });
});

describe("creating a draft", () => {
  it("sends plain addresses and attachments, and answers as before", async () => {
    const google = server();
    const { body } = await google.call("gmail_create_draft", {
      to: "Ann <a@example.test>",
      subject: "S",
      body: "B",
      attachments: [{ filename: "a.pdf", mime_type: "application/pdf", base64: btoa("%PDF") }],
    });
    expect(google.sent("create_draft")).toEqual([
      { to: ["a@example.test"], subject: "S", body: "B", attachments: [{ filename: "a.pdf", mimeType: "application/pdf", content: btoa("%PDF") }] },
    ]);
    expect(body).toMatchObject({ id: "FAKE-d1", message: { id: "FAKE-dm1" }, attachments: [{ filename: "a.pdf" }], attachmentBytes: 4 });
  });

  it("a reply takes its subject from the message it answers", async () => {
    const google = server();
    await google.call("gmail_create_draft", { to: "a@example.test", body: "B", in_reply_to_message_id: "FAKE-m1" });
    expect(google.sent("create_draft")[0]).toMatchObject({ subject: "Re: Contract", replyToMessageId: "FAKE-m1" });
  });

  it.each([
    ["a thread with no message to answer", { subject: "S", thread_id: "FAKE-t1" }, "in_reply_to_message_id"],
    ["a thread the message is not in", { in_reply_to_message_id: "FAKE-m1", thread_id: "FAKE-t9" }, "is not the thread"],
    ["no subject", {}, "subject is required"],
    ["a recipient that is not an address", { to: "Ann", subject: "S" }, "not an email address"],
  ])("refuses %s, creating nothing", async (_what, args, says) => {
    const google = server();
    const { isError, text } = await google.call("gmail_create_draft", { to: "a@example.test", body: "B", ...args });
    expect(isError).toBe(true);
    expect(text).toContain(says);
    expect(google.sent("create_draft")).toEqual([]);
  });
});

describe("attaching Drive files to a new draft", () => {
  const create = (google: ReturnType<typeof server>, args: Args) =>
    google.call("gmail_create_draft", { to: "a@example.test", subject: "S", body: "B", ...args });

  it("fetches a stored file as it is and a Google Doc as a PDF", async () => {
    const drive = driveServer([
      { id: "FAKE-pdf", title: "a.pdf", mimeType: "application/pdf", content: "%PDF" },
      { id: "FAKE-doc", title: "Notes", mimeType: "application/vnd.google-apps.document" },
    ]);
    const google = server({}, drive.drive);
    await create(google, { drive_attachments: [{ file_id: "FAKE-pdf" }, { file_id: "FAKE-doc" }] });
    expect(google.sent("create_draft")[0]!.attachments).toEqual([
      { filename: "a.pdf", mimeType: "application/pdf", content: btoa("%PDF") },
      { filename: "Notes.pdf", mimeType: "application/pdf", content: btoa("exported") },
    ]);
  });

  const file = { filename: "a.pdf", mime_type: "application/pdf", base64: btoa("%PDF") };
  it.each([
    ["base64 that is not", { attachments: [{ ...file, base64: "not base64!" }] }, "base64"],
    ["an inline file over the inline cap", { attachments: [{ ...file, base64: "A".repeat(8_000_000) }] }, "drive_attachments"],
    ["more files than it will hold", { attachments: Array(11).fill(file) }, "at most 10"],
    ["a file Drive does not have", { drive_attachments: [{ file_id: "FAKE-gone" }], drive_account: "b@example.test" }, "b@example.test"],
    ["a file too big for one message", { drive_attachments: [{ file_id: "FAKE-big" }] }, "cap is"],
  ])("refuses %s, creating nothing", async (_what, args, says) => {
    const drive = driveServer([{ id: "FAKE-big", title: "b.zip", mimeType: "application/zip", size: FILE_CAPS.googleMcp + 1 }]);
    const google = server({}, drive.drive);
    const { isError, text } = await create(google, args);
    expect(isError).toBe(true);
    expect(text).toContain(says);
    expect(google.sent("create_draft")).toEqual([]);
    expect(drive.names()).not.toContain("download_file_content");
  });
});

describe("changing a draft", () => {
  const update = (google: ReturnType<typeof server>, args: Args) => google.call("gmail_update_draft", { draft_id: "FAKE-d1", ...args });
  const file = { filename: "a.pdf", mime_type: "application/pdf", base64: btoa("%PDF") };

  it("sends only what changed, once the draft is known to have no attachments", async () => {
    const google = server();
    const { body } = await update(google, { subject: "New", add_attachments: [file] });
    expect(google.calls.map((c) => c.name)).toEqual(["get_draft", "update_draft"]);
    expect(google.sent("get_draft")).toEqual([{ draftId: "FAKE-d1", messageFormat: "RAW" }]);
    expect(google.sent("update_draft")).toEqual([
      { draftId: "FAKE-d1", subject: "New", attachments: [{ filename: "a.pdf", mimeType: "application/pdf", content: btoa("%PDF") }] },
    ]);
    expect(body).toMatchObject({ updated: ["subject"], attachments: [{ filename: "a.pdf" }] });
  });

  it.each([
    ["Google will not show it raw", refuse("Gmail: INVALID_ARGUMENT")],
    ["Google cannot be asked", refuse("Gmail did not answer in time.")],
    ["Google answers without the raw message", () => DRAFT],
  ])("refuses when attachments might be lost: %s", async (_why, get_draft) => {
    for (const change of [{ subject: "New" }, { add_attachments: [file] }]) {
      const google = server({ get_draft });
      const { isError, text } = await update(google, change);
      expect(isError).toBe(true);
      expect(text).toContain("Nothing was changed");
      expect(google.sent("update_draft")).toEqual([]);
    }
  });

  it('replaces every attachment when told to with "*"', async () => {
    const google = server({ get_draft: refuse("Gmail: INVALID_ARGUMENT") });
    const { body } = await update(google, { remove_attachments: ["*"], add_attachments: [file] });
    expect(google.calls.map((c) => c.name)).toEqual(["update_draft"]);
    expect(body).toMatchObject({ attachments: [{ filename: "a.pdf" }] });
  });

  it.each([
    ["emptying cc", { cc: "" }],
    ["emptying the subject", { subject: " " }],
  ])("refuses %s, which the server would ignore or get wrong", async (_what, args) => {
    const google = server();
    const { isError, text } = await update(google, args);
    expect(isError).toBe(true);
    expect(text).toContain("Nothing was changed");
    expect(google.calls).toEqual([]);
  });

  it("says a draft is missing rather than that it has attachments", async () => {
    const google = server({ get_draft: refuse("Gmail: Requested entity was not found.") });
    expect((await update(google, { subject: "New" })).text).toContain("was not found in this mailbox");
  });
});

describe("a draft's whole attachment list, by ref", () => {
  const A = "a".repeat(32);
  const B = "b".repeat(32);
  const setup = async (sizes: [number, number] = [4, 4]) => {
    const drive = driveServer([
      { id: "FAKE-pdf", title: "d.pdf", mimeType: "application/pdf", content: "%PDF" },
      { id: "FAKE-doc", title: "Notes", mimeType: "application/vnd.google-apps.document" },
    ]);
    const files = fakeContext({ drive: drive.drive });
    for (const [i, id] of [A, B].entries()) {
      await files.staging().put(id, { name: `${id[0]}.txt`, mimeType: "text/plain", size: sizes[i]! }, bytes(id[0]!.repeat(sizes[i]!)));
    }
    // A draft that has attachments.
    return { files, google: server({ get_draft: refuse("Gmail: INVALID_ARGUMENT") }, drive.drive, files) };
  };
  const update = (google: ReturnType<typeof server>, args: Args) => google.call("gmail_update_draft", { draft_id: "FAKE-d1", ...args });

  it("goes round again from staging: create, add a file, then change the text", async () => {
    const { files, google } = await setup();
    const created = await google.call("gmail_create_draft", { to: "a@example.test", subject: "S", body: "B", attachment_refs: [{ ref: `transit:${A}` }] });
    const first = created.body.attachments[0].ref;
    expect(first).toBe(`transit:${A}`);
    const added = await update(google, { attachment_refs: [{ ref: first }, { ref: `transit:${B}` }] });
    const refs = added.body.attachments.map(({ ref }: { ref: string }) => ({ ref }));
    await update(google, { body: "New text", attachment_refs: refs });
    const both = [
      { filename: "a.txt", mimeType: "text/plain", content: btoa("aaaa") },
      { filename: "b.txt", mimeType: "text/plain", content: btoa("bbbb") },
    ];
    expect(google.sent("create_draft")[0]!.attachments).toEqual([both[0]]);
    expect(google.sent("update_draft")).toEqual([
      { draftId: "FAKE-d1", attachments: both },
      { draftId: "FAKE-d1", body: "New text", attachments: both },
    ]);
    expect((await files.staging().stat(A)).size).toBe(4);
  });

  it("mixes sources, renames, and exports Google files", async () => {
    const { google } = await setup();
    await update(google, { attachment_refs: [{ ref: "drive:FAKE-pdf", filename: "Final.pdf" }, { ref: "drive:FAKE-doc", filename: "Minutes" }, { ref: `transit:${A}` }] });
    const sent = google.sent("update_draft")[0]!.attachments as { filename: string }[];
    expect(sent.map((a) => a.filename)).toEqual(["Final.pdf", "Minutes.pdf", "a.txt"]);
  });

  it.each([
    ["a file no longer staged", { attachment_refs: [{ ref: `transit:${A}` }, { ref: `transit:${"c".repeat(32)}` }] }, "nothing is staged"],
    ["a malformed ref", { attachment_refs: [{ ref: `transit:${A}` }, { ref: "transit:nope" }] }, "transit:"],
    ["two lists at once", { attachment_refs: [{ ref: `transit:${A}` }], remove_attachments: ["*"] }, "whole list"],
    ["too many files", { attachment_refs: Array(11).fill({ ref: `transit:${A}` }) }, "at most 10"],
  ])("changes nothing on %s", async (_what, args, says) => {
    const { google } = await setup();
    const { isError, text } = await update(google, args);
    expect(isError).toBe(true);
    expect(text).toContain(says);
    expect(google.calls).toEqual([]);
  });

  it("counts the files together against the limit", async () => {
    const { google } = await setup([FILE_CAPS.googleMcp - 2, 4]);
    const { text } = await update(google, { attachment_refs: [{ ref: `transit:${A}` }, { ref: `transit:${B}` }] });
    expect(text).toContain("and 2 of the draft's");
    expect(google.calls).toEqual([]);
  });

  it("is what the refusal of a partial change points to", async () => {
    const { google } = await setup();
    expect((await update(google, { body: "New" })).text).toContain("attachment_refs");
  });
});

describe("a file sent to a draft", () => {
  const toDraft = { kind: "gmail-draft", draftId: "FAKE-d1" } as const;
  const staged = async (gmail: GmailMcp, size = 4) => {
    const ctx = fakeContext({ gmail });
    const { id } = await ctx.staging().put("a".repeat(32), { name: "a.pdf", mimeType: "application/pdf", size }, bytes("x".repeat(size)));
    return { ctx, from: { kind: "transit", id } as const };
  };

  it("is attached when the draft has nothing to lose", async () => {
    const google = server();
    const { ctx, from } = await staged(google.gmail);
    expect(await transfer(from, toDraft, ctx)).toMatchObject({ name: "a.pdf", size: 4, mode: "streamed" });
    expect(google.sent("update_draft")).toEqual([
      { draftId: "FAKE-d1", attachments: [{ filename: "a.pdf", mimeType: "application/pdf", content: btoa("xxxx") }] },
    ]);
  });

  it("is refused when the draft has attachments, or the file is too big", async () => {
    const full = server({ get_draft: refuse("Gmail: INVALID_ARGUMENT") });
    const first = await staged(full.gmail);
    await expect(transfer(first.from, toDraft, first.ctx)).rejects.toThrow(/attachments the gateway has no copy of/);
    const google = server();
    const second = await staged(google.gmail, FILE_CAPS.googleMcp + 1);
    await expect(transfer(second.from, toDraft, second.ctx)).rejects.toThrow(/cap is/);
    expect([...full.sent("update_draft"), ...google.calls]).toEqual([]);
  });
});

describe("labels and filters", () => {
  it("translate names and leave out empty lists", async () => {
    const google = server({
      create_label: () => ({ labelId: "Label_1", name: "Tax", labelType: "USER" }),
      update_message_labels: () => ({ messageId: "FAKE-m1", labelIds: ["Label_1"] }),
    });
    expect((await google.call("gmail_create_label", { name: "Tax" })).body).toEqual({ id: "Label_1", name: "Tax", type: "USER" });
    expect((await google.call("gmail_modify_labels", { message_id: "FAKE-m1", remove_label_ids: ["INBOX"] })).body).toEqual({ id: "FAKE-m1", labelIds: ["Label_1"] });
    await google.call("gmail_update_label", { label_id: "Label_1", name: "Tax 2" });
    await google.call("gmail_create_filter", { from: "a@example.test", add_label_ids: ["Label_1"] });
    expect(google.calls.map((c) => c.args)).toEqual([
      { displayName: "Tax" },
      { messageId: "FAKE-m1", removeLabelIds: ["INBOX"] },
      { labelId: "Label_1", displayName: "Tax 2" },
      { criteria: { from: "a@example.test" }, action: { addLabelIds: ["Label_1"] } },
    ]);
  });

  it("passes on that a filter is waiting for approval", async () => {
    const google = server({
      create_filter: () => {
        throw new ApprovalPendingError("FAKE-approval", "https://gw.example.test/manage/approvals");
      },
    });
    expect((await google.call("gmail_create_filter", { from: "a", remove_label_ids: ["INBOX"] })).body.status).toBe("waiting_for_approval");
  });

  it.each([
    ["gmail_modify_labels", { message_id: "m", add_label_ids: ["TRASH"] }],
    ["gmail_get_attachment", { message_id: "m", attachment_id: "a" }],
  ])("%s says it cannot be done, and does nothing", async (name, args) => {
    const google = server();
    const { isError, text } = await google.call(name, args);
    expect(isError).toBe(true);
    expect(text).toContain("Google's MCP server");
    expect(google.calls).toEqual([]);
  });
});

describe("an attachment, once it can be fetched by mail", () => {
  const file = { id: "FAKE-staged", name: "c.pdf", mimeType: "application/pdf", size: 3, expiresAt: 0 };
  const fetching = (size = 3) => {
    const { gmail } = server();
    const asked: string[][] = [];
    const mail = {
      attachment: async (_gmail: unknown, messageId: string, id: string) => (asked.push([messageId, id]), { ...file, size }),
      open: async (id: string) => (expect(id).toBe("FAKE-staged"), { file, body: bytes("abc") }),
    };
    (gmail as unknown as { mail: unknown }).mail = mail;
    return { gmail, asked };
  };
  const tool = async (gmail: GmailMcp) => {
    const handlers = new Map<string, (args: Args) => Promise<{ content: { text: string }[]; isError?: boolean }>>();
    registerGmailReadTools({ registerTool: (n: string, _c: unknown, h: never) => handlers.set(n, h) } as never, async () => gmail);
    return handlers.get("gmail_get_attachment")!({ message_id: "FAKE-m1", attachment_id: "FAKE-a1" });
  };

  it("gmail_get_attachment answers with the bytes", async () => {
    const { gmail, asked } = fetching();
    const result = await tool(gmail);
    expect(JSON.parse(result.content[0]!.text)).toEqual({ size: 3, base64: "YWJj" });
    expect(asked).toEqual([["FAKE-m1", "FAKE-a1"]]);
  });

  it("the inline cap still holds", async () => {
    const result = await tool(fetching(5_000_000).gmail);
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toMatch(/cap is/);
  });

  it("a gmail: ref can be filed", async () => {
    const { gmail, asked } = fetching();
    const source = makeSource({ kind: "gmail", messageId: "FAKE-m1", attachmentId: "FAKE-a1" }, { gmail: async () => gmail } as never);
    const { meta, body } = await source.open();
    expect(meta).toMatchObject({ name: "c.pdf", mimeType: "application/pdf", size: 3 });
    expect(await new Response(body as BodyInit).text()).toBe("abc");
    expect(asked).toHaveLength(1);
  });
});
