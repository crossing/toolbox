// The files of drafts. What matters: a change never costs a draft a file, a
// draft edited elsewhere is not guessed at, and copies go when the draft does,
// but not because Gmail could not be asked.

import { describe, expect, it } from "vitest";
import { DraftFiles, sweepDraftFiles } from "../src/draftfiles";
import { StagingArea } from "../src/files/staging";
import { transfer } from "../src/files/transfer";
import { registerGmailReadTools, registerGmailWriteTools } from "../src/gmail";
import { GmailMcp } from "../src/gmailmcp";
import { GoogleMcpError } from "../src/googlemcp";
import { bytes, fakeContext, fakeVault } from "./files-fake";
import { fakeBucket } from "./r2fake";

type Args = Record<string, any>;
const ACCOUNT = "owner@example.test";
const DAY = 24 * 60 * 60 * 1000;
const file = (filename: string, content = filename) => ({ filename, mime_type: "text/plain", base64: btoa(content) });

/** Gmail as it treats drafts: every change gives a new message id and keeps only the attachments it is given. */
function setup() {
  const clock = { now: 1_800_000_000_000 };
  const r2 = fakeBucket();
  r2.clock.now = () => clock.now;
  const area = new StagingArea(r2.bucket, ACCOUNT, () => clock.now, "drafts");
  const vault = fakeVault();
  const drafts = new Map<string, { messageId: string; body: string; attachments: { filename: string; content: string }[] }>();
  let n = 0;
  const failing = { update: false };
  const find = (id: string) => {
    const draft = drafts.get(id);
    if (!draft) throw new GoogleMcpError("Gmail: The requested draft could not be found.");
    return draft;
  };
  const tools: Record<string, (args: Args) => unknown> = {
    create_draft: (args) => {
      const id = `FAKE-d${++n}`;
      drafts.set(id, { messageId: `FAKE-m${++n}`, body: args.body, attachments: args.attachments ?? [] });
      return { id, messageId: drafts.get(id)!.messageId };
    },
    update_draft: (args) => {
      if (failing.update) throw new GoogleMcpError("Gmail: rejected.");
      const draft = find(args.draftId);
      Object.assign(draft, { messageId: `FAKE-m${++n}`, attachments: args.attachments ?? [] }, args.body && { body: args.body });
      return { id: args.draftId, messageId: draft.messageId };
    },
    get_draft: (args) => {
      const draft = find(args.draftId);
      if (args.messageFormat === "RAW" && draft.attachments.length > 0) throw new GoogleMcpError("Gmail: INVALID_ARGUMENT");
      return { id: args.draftId, messageId: draft.messageId, ...(args.messageFormat === "RAW" && { raw: "RnJvbTog" }) };
    },
    list_drafts: () => ({ drafts: [...drafts].map(([id, { messageId, body }]) => ({ id, messageId, plaintextBody: body })) }),
  };
  const kept = new DraftFiles(vault, area, ACCOUNT, () => clock.now);
  const reads = { count: 0 };
  const rest = {
    files: async (id: string) => {
      reads.count++;
      const { messageId, attachments } = find(id);
      return { messageId, files: attachments.map((a) => ({ filename: a.filename, mimeType: "text/plain", base64: a.content })) };
    },
  } as never;
  const gmail = new GmailMcp({ callTool: async (_service: string, name: string, args: Args) => tools[name]!(args) } as never, undefined, kept, rest);
  const handlers = new Map<string, (args: Args) => Promise<{ content: { text: string }[]; isError?: boolean }>>();
  const register = { registerTool: (name: string, _config: unknown, handler: never) => handlers.set(name, handler) };
  const files = fakeContext({ gmail });
  registerGmailReadTools(register as never, async () => gmail);
  registerGmailWriteTools(register as never, async () => gmail, (async () => ({})) as never, files);
  const call = async (name: string, args: Args) => {
    const result = await handlers.get(name)!(args);
    const text = result.content[0]!.text;
    return { isError: result.isError === true, text, body: result.isError ? undefined : JSON.parse(text) };
  };
  const create = async (...attachments: ReturnType<typeof file>[]) =>
    (await call("gmail_create_draft", { to: "a@example.test", subject: "S", body: "B", attachments })).body.id as string;
  const has = (id: string) => drafts.get(id)!.attachments.map((a) => [a.filename, atob(a.content)]);
  const sweep = (exists = async (_account: string, id: string) => (await gmail.draftMessageId(id)) !== null) =>
    sweepDraftFiles({ vault, area, exists, now: clock.now });
  return { ...r2, reads, clock, area, vault, drafts, failing, gmail, files, call, create, has, sweep };
}

describe("a draft the gateway wrote", () => {
  it("keeps its files through every kind of change, however old it is", async () => {
    const t = setup();
    const id = await t.create(file("a.txt"), file("b.txt"));
    t.clock.now += 400 * DAY;
    await t.sweep();
    await t.call("gmail_update_draft", { draft_id: id, body: "New" });
    expect(t.has(id)).toEqual([["a.txt", "a.txt"], ["b.txt", "b.txt"]]);
    await t.call("gmail_update_draft", { draft_id: id, add_attachments: [file("c.txt")] });
    const removed = await t.call("gmail_update_draft", { draft_id: id, remove_attachments: ["a.txt"] });
    expect(t.has(id)).toEqual([["b.txt", "b.txt"], ["c.txt", "c.txt"]]);
    expect(removed.body.attachments.map((a: Args) => a.filename)).toEqual(["b.txt", "c.txt"]);
    expect(t.drafts.get(id)!.body).toBe("New");
    // Only what the draft has is still stored.
    expect(t.objects.size).toBe(2);
  });

  it("takes one more file by file_transfer", async () => {
    const t = setup();
    const id = await t.create(file("a.txt"));
    await t.files.staging().put("f".repeat(32), { name: "s.txt", mimeType: "text/plain", size: 2 }, bytes("ss"));
    await transfer({ kind: "transit", id: "f".repeat(32) }, { kind: "gmail-draft", draftId: id }, t.files);
    expect(t.has(id)).toEqual([["a.txt", "a.txt"], ["s.txt", "ss"]]);
  });

  it("shows its files in the list", async () => {
    const t = setup();
    await t.create(file("a.txt"));
    const { body } = await t.call("gmail_list_drafts", {});
    expect(body.drafts[0].attachments).toEqual([{ filename: "a.txt", mimeType: "text/plain", size: 5 }]);
  });

  it.each([
    ["a file it does not have", { remove_attachments: ["z.txt"] }, 'known: "a.txt"'],
    ["too much together", { add_attachments: [file("big", "x".repeat(4_000_000)), file("big2", "x".repeat(4_000_000))] }, "cap is"],
    ["too many together", { add_attachments: Array.from({ length: 10 }, (_, i) => file(`${i}`)) }, "at most 10"],
  ])("is left alone on %s", async (_what, change, says) => {
    const t = setup();
    const id = await t.create({ ...file("a.txt"), base64: btoa("y".repeat(3_000_000)) });
    const before = structuredClone(t.drafts.get(id));
    const { isError, text } = await t.call("gmail_update_draft", { draft_id: id, ...change });
    expect(isError).toBe(true);
    expect(text).toContain(says);
    expect(t.drafts.get(id)).toEqual(before);
  });

  it("is left alone when a copy is missing", async () => {
    const t = setup();
    const id = await t.create(file("a.txt"));
    t.objects.clear();
    const { text } = await t.call("gmail_update_draft", { draft_id: id, body: "New" });
    expect(text).toContain("attachment_refs");
    expect(t.has(id)).toEqual([["a.txt", "a.txt"]]);
  });

  it("still knows its files after a change Google refused", async () => {
    const t = setup();
    const id = await t.create(file("a.txt"));
    t.failing.update = true;
    expect((await t.call("gmail_update_draft", { draft_id: id, add_attachments: [file("b.txt")] })).isError).toBe(true);
    t.failing.update = false;
    await t.call("gmail_update_draft", { draft_id: id, body: "New" });
    expect(t.has(id)).toEqual([["a.txt", "a.txt"]]);
  });

  it("says so when its files could not be kept", async () => {
    const t = setup();
    t.bucket.put = async () => Promise.reject(new Error("R2 is down"));
    const { body } = await t.call("gmail_create_draft", { to: "a@example.test", subject: "S", body: "B", attachments: [file("a.txt")] });
    expect(body.note).toContain("attachment_refs");
    expect((await t.call("gmail_update_draft", { draft_id: body.id, body: "New" })).isError).toBe(true);
    expect(t.has(body.id)).toHaveLength(1);
  });
});

describe("a draft edited in Gmail since", () => {
  const edited = async (attachments?: { filename: string; content: string }[]) => {
    const t = setup();
    const id = await t.create(file("a.txt"));
    const draft = t.drafts.get(id)!;
    draft.messageId = "FAKE-elsewhere";
    draft.attachments = attachments ?? [...draft.attachments, { filename: "hand.txt", content: btoa("h") }];
    return { t, id };
  };

  it.each([
    ["a file added", undefined, ["a.txt", "a.txt"], ["hand.txt", "h"]],
    ["a file replaced by one of the same name and size", [{ filename: "a.txt", content: btoa("A.TXT") }], ["a.txt", "A.TXT"]],
    ["a second file of the same name", [1, 2].map((n) => ({ filename: "a.txt", content: btoa(`${n}`) })), ["a.txt", "1"], ["a.txt", "2"]],
  ])("keeps %s, whatever is changed next", async (_what, attachments, ...files) => {
    const { t, id } = await edited(attachments as never);
    await t.call("gmail_update_draft", { draft_id: id, body: "New" });
    expect(t.has(id)).toEqual(files);
    await t.call("gmail_update_draft", { draft_id: id, add_attachments: [file("b.txt")] });
    expect(t.has(id)).toEqual([...files, ["b.txt", "b.txt"]]);
    // Its files are known from the first change on, and the old copies are gone.
    expect(t.reads.count).toBe(1);
    expect(t.objects.size).toBe(files.length + 1);
  });

  it("can lose a file that was added there, by name", async () => {
    const { t, id } = await edited();
    expect((await t.call("gmail_update_draft", { draft_id: id, remove_attachments: ["hand.txt"] })).isError).toBe(false);
    expect(t.has(id)).toEqual([["a.txt", "a.txt"]]);
  });

  it("is not touched when its files are too large, or cannot be copied", async () => {
    const big = await edited([{ filename: "big", content: btoa("x".repeat(10 * 1024 * 1024 + 1)) }]);
    const { text } = await big.t.call("gmail_update_draft", { draft_id: big.id, body: "New" });
    expect(text).toContain("cap is");
    expect(big.t.has(big.id)[0]![0]).toBe("big");
    const { t, id } = await edited();
    t.bucket.put = async () => Promise.reject(new Error("R2 is down"));
    expect((await t.call("gmail_update_draft", { draft_id: id, body: "New" })).text).toContain("Nothing was changed");
    expect(t.has(id)).toHaveLength(2);
  });

  it("does not get back a file that was removed there", async () => {
    const t = setup();
    const id = await t.create(file("a.txt"), file("b.txt"));
    Object.assign(t.drafts.get(id)!, { messageId: "FAKE-elsewhere", attachments: [{ filename: "b.txt", content: btoa("b.txt") }] });
    await t.call("gmail_update_draft", { draft_id: id, body: "New" });
    expect(t.has(id)).toEqual([["b.txt", "b.txt"]]);
  });

  it("needs no question when it plainly has no files left", async () => {
    const { t, id } = await edited([]);
    await t.call("gmail_update_draft", { draft_id: id, body: "New" });
    expect(t.drafts.get(id)).toMatchObject({ body: "New", attachments: [] });
  });
});

describe("the daily clean-up", () => {
  it("deletes the files of a draft that is gone, and no others", async () => {
    const t = setup();
    const gone = await t.create(file("a.txt"));
    const stays = await t.create(file("b.txt"));
    t.drafts.delete(gone);
    expect(await t.sweep()).toEqual({ forgotten: 1, orphans: 0, unsure: 0 });
    expect(t.objects.size).toBe(1);
    expect(t.vault.listDraftFiles().map((row) => row.draftId)).toEqual([stays]);
  });

  it("deletes nothing when Gmail cannot be asked", async () => {
    const t = setup();
    await t.create(file("a.txt"));
    expect(await t.sweep(() => Promise.reject(new GoogleMcpError("Gmail did not answer in time.")))).toMatchObject({ forgotten: 0, unsure: 1 });
    expect(t.objects.size).toBe(1);
  });

  it("deletes a copy no draft names, once it is a day old", async () => {
    const t = setup();
    await t.area.put("e".repeat(32), { name: "x", mimeType: "text/plain", size: 1 }, bytes("x"));
    expect((await t.sweep()).orphans).toBe(0);
    t.clock.now += 2 * DAY;
    expect((await t.sweep()).orphans).toBe(1);
    expect(t.objects.size).toBe(0);
  });
});

it("unlinking the account forgets its drafts", () => {
  const vault = fakeVault();
  vault.putAccount("google-mcp", ACCOUNT, "FAKE", []);
  vault.putDraftFiles({ account: ACCOUNT, draftId: "FAKE-d1", messageId: "FAKE-m1", files: [], updatedAt: 1 });
  vault.deleteAccount("google-mcp", ACCOUNT);
  expect(vault.listDraftFiles()).toEqual([]);
});
