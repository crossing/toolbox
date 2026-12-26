// Drive over Google's MCP server: the arguments it is sent, what the tools and
// the file layer make of its replies, and which way an account is reached.
//
// GOOGLE_TOOLS is the argument list Google's server published on 2026-12-26
// (tools/list needs no login); the fake server below refuses anything else.

import { describe, expect, it } from "vitest";
import { registerDriveReadTools, registerDriveWriteTools } from "../src/drive";
import { DriveMcp, translateDriveQuery } from "../src/drivemcp";
import { transfer } from "../src/files/transfer";
import { FILE_CAPS } from "../src/files/types";
import { ApprovalPendingError, GoogleMcpError } from "../src/googlemcp";
import { resolveGoogleAccount, routeKey } from "../src/googleroute";
import { bytes, fakeContext, fakeVault } from "./files-fake";

type Args = Record<string, unknown>;

const GOOGLE_TOOLS: Record<string, { required: string[]; properties: string[] }> = {
  copy_file: { required: ["fileId"], properties: ["fileId","parentId","pregeneratedId","title"] },
  create_file: { required: ["title"], properties: ["addAppProperties","base64Content","content","contentMimeType","disableConversionToGoogleType","inheritedPermissionsDisabled","mimeType","parentId","pregeneratedId","textContent","title"] },
  download_file_content: { required: ["fileId"], properties: ["exportMimeType","fileId","revisionId"] },
  get_file_metadata: { required: ["fileId"], properties: ["excludeContentSnippets","fileId","includeExternalityState","includeRichMetadata","snippetVerbosity"] },
  search_files: { required: [], properties: ["excludeContentSnippets","includeExternalityState","includeRichMetadata","orderBy","pageSize","pageToken","query","snippetVerbosity"] },
  trash_file: { required: ["fileId"], properties: ["fileId"] },
  update_file: { required: ["fileId"], properties: ["description","downloadRestriction","etag","fileId","folderColorRgb","inheritedPermissionsDisabled","parentId","readOnly","readOnlyReason","removeAppProperties","starred","title","upsertAppProperties","writersCanShare"] },
  upload_file_revision: { required: ["fileId"], properties: ["base64Content","contentMimeType","etag","fileId","textContent"] },
};

const DOC = "application/vnd.google-apps.document";
const b64 = (text: string) => btoa(text);

interface Stored {
  id: string;
  title: string;
  mimeType: string;
  parentId?: string;
  content?: string;
}

/** Google's server over a few files; `override` answers a tool its own way (throw to fail it). */
function server(files: Stored[] = [], override: Record<string, (args: Args) => unknown> = {}) {
  const calls: { name: string; args: Args }[] = [];
  const store = new Map(files.map((file) => [file.id, file]));
  const show = (file: Stored) => ({
    id: file.id,
    title: file.title,
    mimeType: file.mimeType,
    parentId: file.parentId ?? "FAKE-parent",
    owner: "owner@example.test",
    viewUrl: `https://drive.example.test/${file.id}`,
    ...(file.content !== undefined && { fileSize: String(file.content.length) }),
  });
  const find = (id: unknown) => {
    const file = store.get(String(id));
    if (!file) throw new GoogleMcpError("Google Drive: File not found.");
    return file;
  };
  const tools: Record<string, (args: Args) => unknown> = {
    get_file_metadata: (args) => show(find(args.fileId)),
    download_file_content: (args) => {
      const file = find(args.fileId);
      return { id: file.id, title: file.title, mimeType: file.mimeType, content: b64(file.content ?? "exported") };
    },
    search_files: () => ({ files: [...store.values()].map(show) }),
    create_file: (args) => {
      const content = args.textContent ?? (args.base64Content === undefined ? undefined : atob(String(args.base64Content)));
      const file: Stored = {
        id: "FAKE-new",
        title: String(args.title),
        mimeType: String(args.contentMimeType),
        ...(args.parentId !== undefined && { parentId: String(args.parentId) }),
        ...(content !== undefined && { content: String(content) }),
      };
      store.set(file.id, file);
      return show(file);
    },
    copy_file: (args) => show({ ...find(args.fileId), id: "FAKE-copy", title: String(args.title), parentId: String(args.parentId) }),
    update_file: (args) => show({ ...find(args.fileId), ...(args.title !== undefined && { title: String(args.title) }) }),
    upload_file_revision: (args) => ({ id: args.fileId }),
    trash_file: () => ({ text: "" }),
    ...override,
  };
  const drive = new DriveMcp({
    async callTool(service: string, name: string, args: Args) {
      expect(service).toBe("drive");
      const known = GOOGLE_TOOLS[name];
      if (!known) throw new Error(`Google has no tool ${name}`);
      expect(known.properties).toEqual(expect.arrayContaining(Object.keys(args)));
      expect(Object.keys(args)).toEqual(expect.arrayContaining(known.required));
      calls.push({ name, args });
      return tools[name]!(args);
    },
  } as never);
  return { drive, calls, names: () => calls.map((call) => call.name) };
}

function toolsOver(drive: DriveMcp) {
  type Handler = (args: Args) => Promise<{ content: { text: string }[]; isError?: boolean }>;
  const handlers = new Map<string, Handler>();
  const register = { registerTool: (name: string, _config: unknown, handler: Handler) => handlers.set(name, handler) };
  registerDriveReadTools(register as never, async () => drive);
  registerDriveWriteTools(register as never, async () => drive);
  return async (name: string, args: Args) => {
    const result = await handlers.get(name)!(args);
    const text = result.content[0]!.text;
    return { isError: result.isError === true, text, body: result.isError ? undefined : JSON.parse(text) };
  };
}

describe("translateDriveQuery", () => {
  it.each([
    ["name contains 'report'", "title contains 'report'"],
    ["'F1' in parents and trashed = false", "parentId = 'F1' and trashed = false"],
    ["not 'F1' in parents", "not parentId = 'F1'"],
    ["'a@example.test' in owners", "owner = 'a@example.test'"],
    ["'a@example.test' in writers", "'a@example.test' in writers"],
    ["sharedWithMe and starred = true", "sharedWithMe = true and starred = true"],
    ["sharedWithMe = true", "sharedWithMe = true"],
    ["fullText contains 'my name in parents'", "fullText contains 'my name in parents'"],
    ["name = 'O\\'Neil' and name != 'x'", "title = 'O\\'Neil' and title != 'x'"],
    ["name = 'sharedWithMe'", "title = 'sharedWithMe'"],
  ])("%s", (from, to) => expect(translateDriveQuery(from)).toBe(to));
});

describe("the drive tools", () => {
  const pdf: Stored = { id: "FAKE-pdf", title: "a.pdf", mimeType: "application/pdf", content: "%PDF" };
  const doc: Stored = { id: "FAKE-doc", title: "Notes", mimeType: DOC };

  it("search answers with the field names the tool has always used", async () => {
    const google = server([pdf]);
    const { body } = await toolsOver(google.drive)("drive_search", { query: "name contains 'a'" });
    expect(body.files).toEqual([
      {
        id: "FAKE-pdf",
        name: "a.pdf",
        mimeType: "application/pdf",
        size: "4",
        parents: ["FAKE-parent"],
        webViewLink: "https://drive.example.test/FAKE-pdf",
        owners: [{ emailAddress: "owner@example.test" }],
      },
    ]);
    expect(google.calls[0]!.args).toMatchObject({ query: "title contains 'a'", orderBy: "modifiedTime desc", pageSize: 20 });
  });

  it("refuses an order Google's server does not have, before calling it", async () => {
    const google = server([pdf]);
    const { isError, text } = await toolsOver(google.drive)("drive_search", { order_by: "name" });
    expect(isError).toBe(true);
    expect(text).toContain("modifiedTime");
    expect(google.calls).toEqual([]);
  });

  it("reads a Doc as text and a stored file as its bytes", async () => {
    const google = server([doc, { ...pdf, id: "FAKE-txt", content: "hello" }]);
    const call = toolsOver(google.drive);
    expect((await call("drive_read_file", { file_id: "FAKE-doc" })).body).toEqual({ name: "Notes", mimeType: "text/plain", text: "exported" });
    expect((await call("drive_read_file", { file_id: "FAKE-txt" })).body).toMatchObject({ text: "hello" });
    expect(google.calls.filter((c) => c.name === "download_file_content").map((c) => c.args)).toEqual([
      { fileId: "FAKE-doc", exportMimeType: "text/plain" },
      { fileId: "FAKE-txt" },
    ]);
  });

  it.each([
    ["a folder by default", {}, { contentMimeType: "application/vnd.google-apps.folder" }],
    ["text kept as text", { content: "x" }, { textContent: "x", contentMimeType: "text/plain", disableConversionToGoogleType: true }],
    ["Markdown kept as Markdown", { content: "# x", mime_type: "text/markdown" }, { textContent: "# x", contentMimeType: "text/markdown", disableConversionToGoogleType: true }],
    ["text turned into a Doc", { content: "x", mime_type: DOC }, { textContent: "x", contentMimeType: "text/plain" }],
    ["bytes kept as they are", { base64: b64("%PDF"), mime_type: "application/pdf" }, { base64Content: b64("%PDF"), contentMimeType: "application/pdf", disableConversionToGoogleType: true }],
  ])("create: %s", async (_what, args, sent) => {
    const google = server();
    await toolsOver(google.drive)("drive_create_file", { name: "n", parent_id: "P", ...args });
    expect(google.calls).toEqual([{ name: "create_file", args: { title: "n", parentId: "P", ...sent } }]);
  });

  it("moves with the new folder alone, which replaces the old one", async () => {
    const google = server([pdf]);
    await toolsOver(google.drive)("drive_update_file", { file_id: "FAKE-pdf", add_parent_id: "NEW", remove_parent_id: "OLD" });
    expect(google.calls).toEqual([{ name: "update_file", args: { fileId: "FAKE-pdf", parentId: "NEW" } }]);
  });

  it.each([
    ["details and content together", { name: "n", content: "x" }, "two calls"],
    ["only taking it out of a folder", { remove_parent_id: "OLD" }, "add_parent_id"],
    ["nothing at all", {}, "nothing to update"],
  ])("update refuses %s, changing nothing", async (_what, args, says) => {
    const google = server([pdf]);
    const { isError, text } = await toolsOver(google.drive)("drive_update_file", { file_id: "FAKE-pdf", ...args });
    expect(isError).toBe(true);
    expect(text).toContain(says);
    expect(google.calls).toEqual([]);
  });

  it("replaces a stored file's content under its own type, and refuses a Doc's", async () => {
    const google = server([doc, { ...pdf, id: "FAKE-md", mimeType: "text/markdown" }]);
    const call = toolsOver(google.drive);
    await call("drive_update_file", { file_id: "FAKE-md", content: "# y" });
    expect(google.calls.find((c) => c.name === "upload_file_revision")!.args).toEqual({ fileId: "FAKE-md", textContent: "# y", contentMimeType: "text/markdown" });
    google.calls.length = 0;
    const refused = await call("drive_update_file", { file_id: "FAKE-doc", content: "y" });
    expect(refused.text).toContain("Google-native");
    expect(google.names()).toEqual(["get_file_metadata"]);
  });

  it("passes on that a trashing is waiting for approval", async () => {
    const google = server([pdf], {
      trash_file: () => {
        throw new ApprovalPendingError("FAKE-approval", "https://gw.example.test/manage/approvals");
      },
    });
    const { body } = await toolsOver(google.drive)("drive_trash_file", { file_id: "FAKE-pdf", confirm: true });
    expect(body).toMatchObject({ status: "waiting_for_approval", approval_id: "FAKE-approval" });
  });
});

describe("moving files", () => {
  const staged = async (ctx: ReturnType<typeof fakeContext>, content = "%PDF") =>
    (await ctx.staging().put("a".repeat(32), { name: "a.pdf", mimeType: "application/pdf", size: content.length }, bytes(content))).id;
  const toFolder = { kind: "drive-folder", parentId: "P" } as const;
  const isStaged = (ctx: ReturnType<typeof fakeContext>, id: string) =>
    ctx
      .staging()
      .stat(id)
      .then(() => true, () => false);

  it("files a staged file, and unstages it once Drive hands the same bytes back", async () => {
    const google = server();
    const ctx = fakeContext({ drive: google.drive as never });
    const id = await staged(ctx);
    const result = await transfer({ kind: "transit", id }, toFolder, ctx);
    expect(result).toMatchObject({ ref: "drive:FAKE-new", mode: "moved", verified: true });
    expect(google.names()).toEqual(["create_file", "download_file_content"]);
    expect(await isStaged(ctx, id)).toBe(false);
  });

  it("keeps the staged file when Drive has something else", async () => {
    const google = server([], { download_file_content: () => ({ content: b64("%PDX") }) });
    const ctx = fakeContext({ drive: google.drive as never });
    const id = await staged(ctx);
    await expect(transfer({ kind: "transit", id }, toFolder, ctx)).rejects.toThrow(/different content/);
    expect(await isStaged(ctx, id)).toBe(true);
  });

  it("keeps the staged file when it cannot be read back", async () => {
    const google = server([], {
      download_file_content: () => {
        throw new GoogleMcpError("Google Drive did not answer in time.");
      },
    });
    const ctx = fakeContext({ drive: google.drive as never });
    const id = await staged(ctx);
    expect((await transfer({ kind: "transit", id }, toFolder, ctx)).mode).toBe("streamed");
    expect(await isStaged(ctx, id)).toBe(true);
  });

  it("copies within the account server-side", async () => {
    const google = server([{ id: "FAKE-pdf", title: "a.pdf", mimeType: "application/pdf", content: "%PDF" }]);
    const result = await transfer({ kind: "drive", fileId: "FAKE-pdf" }, toFolder, fakeContext({ drive: google.drive as never }));
    expect(result).toMatchObject({ ref: "drive:FAKE-copy", mode: "copied" });
    expect(google.names()).toEqual(["get_file_metadata", "copy_file"]);
  });

  it("refuses a file too big for one message before moving any of it, either way", async () => {
    const size = String(FILE_CAPS.googleMcp + 1);
    const google = server([], { get_file_metadata: () => ({ id: "FAKE-big", title: "big.bin", mimeType: "application/zip", fileSize: size }) });
    const ctx = fakeContext({ drive: google.drive as never });
    await expect(transfer({ kind: "drive", fileId: "FAKE-big" }, { kind: "drive-folder", parentId: "_Transit" }, ctx)).rejects.toThrow(/cap is/);
    expect(google.names()).toEqual(["get_file_metadata"]);

    google.calls.length = 0;
    let read = false;
    const bridge = {
      openMedia: async () => ({
        filename: "big.bin",
        mimeType: "application/zip",
        size: Number(size),
        body: new ReadableStream({ pull: () => void (read = true) }, { highWaterMark: 0 }),
      }),
    };
    const from = { kind: "wa", chatJid: "x@g.us", messageId: "M" } as const;
    await expect(transfer(from, toFolder, fakeContext({ drive: google.drive as never, whatsapp: bridge }))).rejects.toThrow(/cap is/);
    expect(google.calls).toEqual([]);
    expect(read).toBe(false);
  });

  it("says which account was asked when a file is not there", async () => {
    const ctx = fakeContext({ drive: server().drive as never });
    await expect(transfer({ kind: "drive", fileId: "FAKE-gone" }, toFolder, ctx)).rejects.toThrow(/was not found in the default Drive account/);
  });

  it("refuses a short download rather than passing it on", async () => {
    const google = server([{ id: "FAKE-pdf", title: "a.pdf", mimeType: "application/pdf", content: "%PDF" }], {
      download_file_content: () => ({ content: b64("%P") }),
    });
    await expect(google.drive.download("FAKE-pdf", { name: "a.pdf", size: 4 })).rejects.toThrow(/2 bytes/);
  });
});

describe("resolveGoogleAccount", () => {
  const linked = (...accounts: [string, string][]) => {
    const vault = fakeVault();
    for (const [service, label] of accounts) vault.putAccount(service, label, "sealed", []);
    return vault;
  };

  it("stays on REST until the account is switched, and only for the switched service", async () => {
    const vault = linked(["google", "a@example.test"], ["google-mcp", "a@example.test"]);
    expect((await resolveGoogleAccount(vault, "drive")).via).toBe("rest");
    vault.setSetting(routeKey("drive", "a@example.test"), "mcp");
    expect(await resolveGoogleAccount(vault, "drive")).toEqual({ via: "mcp", accountService: "google-mcp", label: "a@example.test" });
    expect((await resolveGoogleAccount(vault, "gmail")).via).toBe("rest");
    expect((await resolveGoogleAccount(vault, "other")).via).toBe("rest");
  });

  it("does not fall back to REST, or to another account, when the MCP link is gone", async () => {
    const vault = linked(["google", "a@example.test"], ["google-mcp", "b@example.test"]);
    vault.setSetting(routeKey("drive", "a@example.test"), "mcp");
    await expect(resolveGoogleAccount(vault, "drive")).rejects.toThrow(/a@example\.test/);
  });

  it("reaches an account linked only through the MCP client without a switch", async () => {
    const vault = linked(["google", "a@example.test"], ["google-mcp", "b@example.test"]);
    expect((await resolveGoogleAccount(vault, "drive", "b@example.test")).via).toBe("mcp");
    expect((await resolveGoogleAccount(linked(["google-mcp", "b@example.test"]), "drive")).label).toBe("b@example.test");
    await expect(resolveGoogleAccount(vault, "other", "b@example.test")).rejects.toThrow(/no linked other account/);
  });
});
