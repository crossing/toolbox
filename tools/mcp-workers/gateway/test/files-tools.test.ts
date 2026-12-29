// The `files` service's four tools, driven through a fake registerTool with a
// GatewayToolContext over a fake Drive and mailbox. Signed URLs
// are minted with the real signer, so each test can verify what a token binds.
// Ids and accounts are obviously fake.

import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { fileUrl } from "../src/files/http";
import { signToken, verifyToken } from "../src/files/signed";
import { registerFileReadTools, registerFileWriteTools } from "../src/files/tools";
import { StagingArea } from "../src/files/staging";
import { FILE_CAPS } from "../src/files/types";
import { SERVICES, type GatewayToolContext } from "../src/registry";
import { registerRelayTools } from "../src/relay";
import type { GmailMcp } from "../src/gmailmcp";
import { bytes, driveServer, type Stored } from "./files-fake";
import { makeGrantStore } from "./grantfake";
import { fakeBucket } from "./r2fake";

const KEY = "test-files-url-key-not-a-secret";
// One grant store for the file: tokens are minted by the harness and read
// back by tokenPayload, as the real shards serve both sides.
const grants = makeGrantStore();
const ORIGIN = "https://gateway.example";
const PDF = "application/pdf";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

const LEASE: Stored = { id: "FAKEfile01", title: "lease.pdf", mimeType: PDF, size: 1234 };

/** A mailbox whose one attachment has arrived by mail. */
const gmailWith = (name: string, content: string) =>
  ({
    attachment: async () => ({ file: { name, mimeType: PDF, size: content.length }, open: async () => bytes(content) }),
  }) as unknown as GmailMcp;

type Handler = (args: Record<string, unknown>, extra: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

function harness(opts: {
  canWrite?: boolean;
  files?: Stored[];
  gmail?: GmailMcp;
  whatsapp?: unknown;
} = {}) {
  const drive = driveServer(opts.files);
  const resolved: [string, string | undefined][] = [];
  const audits: string[] = [];
  const staging = new StagingArea(fakeBucket().bucket, "owner@example.com");
  const ctx = {
    email: "owner@example.com",
    canWrite: opts.canWrite ?? true,
    async gmailClient(account?: string) {
      resolved.push(["gmail", account]);
      if (!opts.gmail) throw new Error("no gmail scripted");
      return opts.gmail;
    },
    async driveClient(account?: string) {
      resolved.push(["drive", account]);
      return drive.drive;
    },
    async whatsappBridge() {
      return opts.whatsapp as never;
    },
    async freeagentClient() {
      throw new Error("no freeagent scripted");
    },
    staging: () => staging,
    accountOrigin: async (service: string, account?: string) => `google:${account ?? `default-${service}`}`,
    async signFileUrl(req: Parameters<GatewayToolContext["signFileUrl"]>[0]) {
      const { token, grant } = await signToken(KEY, grants, { ...req, userId: "owner@example.com" });
      return { url: fileUrl(ORIGIN, token), expiresAt: grant.exp };
    },
    async audit(tool: string, summary: string) {
      audits.push(`${tool}: ${summary}`);
    },
  } as unknown as GatewayToolContext;

  const tools = new Map<string, Handler>();
  const server = {
    registerTool(name: string, _config: unknown, handler: Handler) {
      tools.set(name, handler);
    },
  } as unknown as McpServer;
  registerFileReadTools(server, ctx);
  registerFileWriteTools(server, ctx);

  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await tools.get(name)!(args, {});
    const text = result.content[0]!.text;
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      // error text
    }
    return { isError: result.isError === true, text, body };
  };
  return { call, drive, resolved, audits, staging };
}

async function tokenPayload(url: string, method: "GET" | "PUT") {
  const token = url.slice(`${ORIGIN}/files/`.length);
  // The URL itself must say nothing about whose file it is or where it goes.
  expect(url).not.toContain("owner@example.com");
  expect(url).not.toContain("FAKE");
  const verified = await verifyToken(KEY, grants, token, method);
  if (!verified.ok) throw new Error(`token did not verify: ${verified.reason}`);
  return verified.grant;
}

describe("file_stat", () => {
  it("reports a Drive file's metadata without downloading it", async () => {
    const { call, drive, resolved } = harness({ files: [LEASE] });
    const { isError, body } = await call("file_stat", { ref: "drive:FAKEfile01?account=work@example.com" });
    expect(isError).toBe(false);
    expect(body).toEqual({
      ref: "drive:FAKEfile01?account=work@example.com",
      name: "lease.pdf",
      mimeType: PDF,
      size: 1234,
    });
    // The ref's account wins, resolved through the drive service's own checks.
    expect(resolved).toEqual([["drive", "work@example.com"]]);
    expect(drive.names()).toEqual(["get_file_metadata"]);
  });

  it("releases the WhatsApp stream a stat had to open", async () => {
    let cancelled = false;
    const whatsapp = {
      async openMedia() {
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return { filename: "scan.pdf", mimeType: PDF, size: 3, body };
      },
    };
    const { call } = harness({ whatsapp });
    const { body } = await call("file_stat", { ref: "wa:447700900000@s.whatsapp.net/FAKEWAMSG01" });
    expect(body).toMatchObject({ name: "scan.pdf", size: 3 });
    expect(cancelled).toBe(true);
  });

  it("explains a malformed ref instead of failing opaquely", async () => {
    const { call } = harness();
    const { isError, text } = await call("file_stat", { ref: "dropbox:xyz" });
    expect(isError).toBe(true);
    expect(text).toMatch(/drive:|gmail:|wa:/);
  });
});

describe("file_transfer", () => {
  it("refuses a WhatsApp send without confirm, before touching any service", async () => {
    const { call, resolved } = harness();
    const { isError, text } = await call("file_transfer", { from: "drive:FAKEfile01", to: "wa:send/447700900111" });
    expect(isError).toBe(true);
    expect(text).toContain("confirm");
    expect(resolved).toEqual([]);
  });

  it("sends to WhatsApp with confirm, passing caption and media type", async () => {
    const sends: unknown[][] = [];
    const whatsapp = {
      async sendFile(...args: unknown[]) {
        sends.push(args);
        return { ok: true, messageId: "FAKESENT1" };
      },
    };
    const { call } = harness({
      whatsapp,
      files: [{ id: "FAKEfile01", title: "photo.jpg", mimeType: "image/jpeg", content: "jpg" }],
    });
    const { isError, body } = await call("file_transfer", {
      from: "drive:FAKEfile01",
      to: "wa:send/447700900111",
      caption: "hi",
      media_type: "image",
      confirm: true,
    });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ mode: "streamed", from: "drive:FAKEfile01", to: "wa:send/447700900111" });
    expect(sends).toEqual([["447700900111", "photo.jpg", btoa("jpg"), "image", "hi"]]);
  });
});

describe("file_upload_url", () => {
  it("signs a single PUT for a new staged file, touching no linked account", async () => {
    const { call, resolved, staging } = harness();
    const { isError, body } = await call("file_upload_url", { name: "2026-10-03 scan.pdf", mime_type: PDF, size: 2048 });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ref: expect.stringMatching(/^transit:[0-9a-f]{32}$/), method: "PUT", max_bytes: 2048 });
    expect(body.curl).toBe(`curl -sS --fail-with-body -T <path> "${body.url as string}"`);
    expect(Date.parse(body.expires_at as string)).toBeGreaterThan(Date.now());
    expect(resolved).toEqual([]);

    expect(await tokenPayload(body.url as string, "PUT")).toMatchObject({
      userId: "owner@example.com",
      account: null,
      method: "PUT",
      target: body.ref,
      upload: { name: "2026-10-03 scan.pdf", mimeType: PDF },
      maxBytes: 2048,
    });
    // Until the upload there is no file, rather than an empty one.
    expect((await call("file_stat", { ref: body.ref })).text).toContain("nothing is staged");
    await expect(staging.stat((body.ref as string).slice(8))).rejects.toMatchObject({ status: 404 });
  });

  it("refuses a size over the signed-PUT ceiling before touching Drive", async () => {
    const { call, drive } = harness();
    const { isError, text } = await call("file_upload_url", {
      name: "huge.bin",
      mime_type: "application/octet-stream",
      size: FILE_CAPS.signedPut + 1,
    });
    expect(isError).toBe(true);
    expect(text).toContain("cap is");
    expect(drive.calls).toEqual([]);
  });
});

describe("file_download_url", () => {
  it("signs a GET for a Drive file at its current size, keeping the ref's account", async () => {
    const { call, resolved } = harness({ files: [LEASE] });
    const { isError, body } = await call("file_download_url", { ref: "drive:FAKEfile01?account=work@example.com" });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ ref: "drive:FAKEfile01?account=work@example.com", name: "lease.pdf", size: 1234 });
    expect(body.staged).toBeUndefined();
    expect(body.curl).toBe(`curl -sS --fail-with-body -o <path> "${body.url as string}"`);
    expect(await tokenPayload(body.url as string, "GET")).toMatchObject({
      account: "work@example.com",
      method: "GET",
      target: "FAKEfile01",
      maxBytes: 1234,
    });
    expect(resolved).toEqual([["drive", "work@example.com"]]);
  });

  it("names the export format in the target for a native Sheet", async () => {
    const { call } = harness({ files: [{ id: "FAKEsheet01", title: "Budget", mimeType: "application/vnd.google-apps.spreadsheet" }] });
    const { body } = await call("file_download_url", { ref: "drive:FAKEsheet01" });
    expect(body.mimeType).toBe(XLSX);
    expect(await tokenPayload(body.url as string, "GET")).toMatchObject({
      account: null,
      target: `FAKEsheet01;export=${XLSX}`,
      maxBytes: 0,
    });
  });

  it("stages a Gmail attachment and signs a GET for the copy", async () => {
    const { call, drive, audits, staging } = harness({ gmail: gmailWith("invoice.pdf", "invoice") });
    const { isError, body } = await call("file_download_url", { ref: "gmail:FAKEMSG01/FAKEATT01?account=work@example.com" });
    expect(isError).toBe(false);
    expect(body).toMatchObject({
      ref: expect.stringMatching(/^transit:[0-9a-f]{32}$/),
      source: "gmail:FAKEMSG01/FAKEATT01?account=work@example.com",
      staged: true,
      name: "invoice.pdf",
      size: 7,
    });
    expect(await tokenPayload(body.url as string, "GET")).toMatchObject({ account: null, target: body.ref, maxBytes: 7 });
    expect((await staging.stat((body.ref as string).slice(8))).origin).toBe("google:work@example.com");
    expect(audits).toEqual([`file_download_url: staged ${body.source as string} -> ${body.ref as string}`]);
    expect(drive.calls).toEqual([]);
  });

  it("serves a staged file as it is, without staging again or the write grant", async () => {
    const { call, staging, audits } = harness({ canWrite: false });
    const id = "0a".repeat(16);
    await staging.put(id, { name: "scan.pdf", mimeType: PDF, size: 3 }, bytes("abc"));
    const { body } = await call("file_download_url", { ref: `transit:${id}` });
    expect(body).toMatchObject({ ref: `transit:${id}`, name: "scan.pdf", mimeType: PDF, size: 3 });
    expect(body.staged).toBeUndefined();
    expect(await tokenPayload(body.url as string, "GET")).toMatchObject({ account: null, target: `transit:${id}` });
    expect(audits).toEqual([]);
  });

  it("refuses to stage without the write grant", async () => {
    const { call, drive } = harness({ canWrite: false, gmail: gmailWith("invoice.pdf", "invoice") });
    const { isError, text } = await call("file_download_url", { ref: "gmail:FAKEMSG01/FAKEATT01" });
    expect(isError).toBe(true);
    expect(text).toContain("write access");
    expect(text).toContain("gmail: ref");
    expect(drive.calls).toEqual([]);
  });

  it("names a freeagent: ref in the refusal", async () => {
    const { call, drive } = harness({ canWrite: false });
    const { isError, text } = await call("file_download_url", { ref: "freeagent:attachment/12345" });
    expect(isError).toBe(true);
    expect(text).toContain("freeagent: ref stages a copy");
    expect(text).not.toContain("gmail");
    expect(drive.calls).toEqual([]);
  });
});

describe("files service", () => {
  it("is registered, on by default, with no account namespace of its own", () => {
    const svc = SERVICES.find((s) => s.id === "files")!;
    expect(svc).toBeDefined();
    expect(svc.defaultEnabled).toBe(true);
    expect(svc.accountService).toBeUndefined();
  });

  it("publishes schemas the SDK can serialize, reads separate from writes", async () => {
    const server = new McpServer({ name: "probe", version: "0" });
    const ctx = {} as GatewayToolContext;
    const svc = SERVICES.find((s) => s.id === "files")!;
    svc.registerRead(server, ctx);
    const listTools = async () =>
      (
        await (
          server.server as unknown as {
            _requestHandlers: Map<
              string,
              (req: unknown, extra: unknown) => Promise<{ tools: { name: string; inputSchema: { properties?: object; required?: string[] }; annotations?: { readOnlyHint?: boolean } }[] }>
            >;
          }
        )._requestHandlers.get("tools/list")!({ method: "tools/list", params: {} }, {})
      ).tools;
    expect((await listTools()).map((t) => t.name).sort()).toEqual(["file_download_url", "file_stat"]);

    svc.registerWrite!(server, ctx);
    const tools = await listTools();
    const byName = new Map(tools.map((t) => [t.name, t]));
    expect([...byName.keys()].sort()).toEqual(["file_download_url", "file_stat", "file_transfer", "file_upload_url"]);
    expect(byName.get("file_stat")!.annotations?.readOnlyHint).toBe(true);
    // Staging a gmail:/wa: ref keeps a copy, so it must not invite auto-approval.
    expect(byName.get("file_download_url")!.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("file_transfer")!.annotations?.readOnlyHint).toBe(false);
    // Every write tool also requires `caller`, added by auditedServer.
    expect(byName.get("file_transfer")!.inputSchema.required!.sort()).toEqual(["caller", "from", "to"]);
    expect(byName.get("file_upload_url")!.inputSchema.required!.sort()).toEqual(["caller", "mime_type", "name", "size"]);
    expect(byName.get("file_stat")!.inputSchema.required ?? []).not.toContain("caller");
  });
});

// The deprecated relay pair, now thin delegations to transfer(): same input
// schema, the old Drive-file result with ref and mode alongside.
describe("relay wrappers", () => {
  async function relay(name: string, args: Record<string, unknown>, parts: { gmail?: GmailMcp; whatsapp?: unknown }) {
    const drive = driveServer();
    const tools = new Map<string, Handler>();
    registerRelayTools(
      { registerTool: (n: string, _c: unknown, h: Handler) => tools.set(n, h) } as unknown as McpServer,
      {
        drive: async () => drive.drive,
        gmail: async () => parts.gmail!,
        whatsapp: async () => parts.whatsapp as never,
        staging: () => new StagingArea(fakeBucket().bucket, "owner@example.com"),
        origin: async () => "google:FAKE",
      },
    );
    const result = await tools.get(name)!(args, {});
    return { result, drive, body: JSON.parse(result.content[0]!.text) as Record<string, unknown> };
  }

  it("drive_save_gmail_attachment streams into the folder under the given name", async () => {
    const { result, drive, body } = await relay(
      "drive_save_gmail_attachment",
      { message_id: "FAKEMSG01", attachment_id: "FAKEATT01", name: "2026-10-03 invoice.pdf", parent_id: "FAKEpara" },
      { gmail: gmailWith("invoice.pdf", "invoice") },
    );
    expect(result.isError).toBeFalsy();
    expect(drive.calls[0]!.args).toMatchObject({ title: "2026-10-03 invoice.pdf", contentMimeType: PDF, parentId: "FAKEpara", base64Content: btoa("invoice") });
    expect(body).toMatchObject({ id: "FAKE-new", bytes: 7, relayed: true, ref: "drive:FAKE-new", mode: "streamed" });
  });

  it("drive_save_gmail_attachment resolves parent_id _Transit as file_transfer does", async () => {
    const { result, drive, body } = await relay(
      "drive_save_gmail_attachment",
      { message_id: "FAKEMSG01", attachment_id: "FAKEATT01", name: "invoice.pdf", parent_id: "_Transit" },
      { gmail: gmailWith("invoice.pdf", "invoice") },
    );
    expect(result.isError).toBeFalsy();
    expect(body).toMatchObject({ bytes: 7, relayed: true, ref: expect.stringMatching(/^transit:/) });
    expect(drive.calls).toEqual([]);
  });

  it("drive_save_whatsapp_media streams past the old inline caps, to the Drive root by default", async () => {
    const size = 3 * 1024 * 1024;
    const whatsapp = {
      async openMedia() {
        return { filename: "big.pdf", mimeType: PDF, size, body: new Response(new Uint8Array(size)).body! };
      },
    };
    const { result, drive, body } = await relay(
      "drive_save_whatsapp_media",
      { message_id: "FAKEWAMSG01", chat_jid: "447700900000@s.whatsapp.net" },
      { whatsapp },
    );
    expect(result.isError).toBeFalsy();
    expect(drive.calls[0]!.args).toMatchObject({ title: "big.pdf", contentMimeType: PDF, parentId: "root" });
    expect(body).toMatchObject({ bytes: size, relayed: true });
  });
});
