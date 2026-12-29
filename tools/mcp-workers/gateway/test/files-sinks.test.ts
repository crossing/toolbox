import { describe, expect, it } from "vitest";
import { freeagentAttachmentBody, makeSink } from "../src/files/sinks";
import { transfer } from "../src/files/transfer";
import { FILE_CAPS } from "../src/files/types";
import { bytes, driveServer, fakeContext, type Stored } from "./files-fake";

const PDF = "application/pdf";
const DEST = "FAKEfolder01";

/** Drive with one file in it. */
const drive = (over: Partial<Stored> = {}) => driveServer([{ id: "FAKEfile01", title: "scan.pdf", mimeType: PDF, content: "abc", ...over }]);
const fromDrive = { kind: "drive", fileId: "FAKEfile01" } as const;

describe("transfer into a Drive folder", () => {
  it("copies within the account server-side, under the new name", async () => {
    const google = drive();
    const result = await transfer(fromDrive, { kind: "drive-folder", parentId: DEST }, fakeContext({ drive: google.drive }), { name: "2026-10-03 scan.pdf" });
    expect(result).toMatchObject({ mode: "copied", ref: "drive:FAKE-copy", name: "2026-10-03 scan.pdf" });
    expect(google.calls.at(-1)).toEqual({ name: "copy_file", args: { fileId: "FAKEfile01", parentId: DEST, title: "2026-10-03 scan.pdf" } });
    expect(google.names()).not.toContain("download_file_content");
  });

  it("stages a Drive file rather than copying it when sent to _Transit", async () => {
    const google = drive();
    const result = await transfer(fromDrive, { kind: "drive-folder", parentId: "_Transit" }, fakeContext({ drive: google.drive }));
    expect(result).toMatchObject({ mode: "streamed", ref: expect.stringMatching(/^transit:[0-9a-f]{32}$/), size: 3 });
    expect(google.names()).toEqual(["get_file_metadata", "download_file_content"]);
  });

  it("streams across Drive accounts rather than copying", async () => {
    const src = drive();
    const dst = driveServer();
    const ctx = fakeContext({ drives: { "": src.drive, "other@example.test": dst.drive } });
    const result = await transfer(fromDrive, { kind: "drive-folder", parentId: DEST, account: "other@example.test" }, ctx);
    expect(result).toMatchObject({ mode: "streamed", ref: "drive:FAKE-new?account=other@example.test" });
    expect(src.names()).toEqual(["get_file_metadata", "download_file_content"]);
    expect(dst.calls).toEqual([
      { name: "create_file", args: { title: "scan.pdf", parentId: DEST, base64Content: btoa("abc"), contentMimeType: PDF, disableConversionToGoogleType: true } },
    ]);
  });
});

describe("transfer into non-Drive sinks", () => {
  it("refuses a file over the sink's cap from stat, before downloading", async () => {
    const google = drive({ size: FILE_CAPS.whatsappSend + 1 });
    const sendFile = () => {
      throw new Error("must not send");
    };
    const ctx = fakeContext({ drive: google.drive, whatsapp: { sendFile } });
    await expect(
      transfer(fromDrive, { kind: "wa-send", recipient: "447700900000" }, ctx),
    ).rejects.toMatchObject({ status: 413 });
    expect(google.names()).not.toContain("download_file_content");
  });

  it("appends the type's extension to a bare name on a WhatsApp send, as the old tool did", async () => {
    const google = drive();
    const sent: unknown[][] = [];
    const whatsapp = {
      async sendFile(...args: unknown[]) {
        sent.push(args);
        return { ok: true, messageId: "FAKEWAOUT01" };
      },
    };
    const result = await transfer(
      fromDrive,
      { kind: "wa-send", recipient: "447700900000" },
      fakeContext({ drive: google.drive, whatsapp }),
      { name: "Invoice" },
    );
    expect(result.name).toBe("Invoice.pdf");
    expect(sent[0]![1]).toBe("Invoice.pdf");
  });

  it("releases the WhatsApp stream stat() opened when the sink's cap refuses it", async () => {
    let cancelled = false;
    const whatsapp = {
      async openMedia() {
        const body = new ReadableStream<Uint8Array>({
          cancel() {
            cancelled = true;
          },
        });
        return { filename: "big.pdf", mimeType: PDF, size: FILE_CAPS.freeagentAttachment + 1, body };
      },
    };
    const freeagent = {
      putUrl() {
        throw new Error("must not upload");
      },
    };
    await expect(
      transfer(
        { kind: "wa", chatJid: "447700900000@s.whatsapp.net", messageId: "FAKEWAMSG01" },
        { kind: "freeagent", target: "bill", id: "1" },
        fakeContext({ whatsapp, freeagent }),
      ),
    ).rejects.toMatchObject({ status: 413 });
    expect(cancelled).toBe(true);
  });

  it("turns a bridge refusal into an error", async () => {
    const sink = makeSink({ kind: "wa-send", recipient: "447700900000" }, fakeContext({
      whatsapp: { sendFile: async () => ({ ok: false, detail: "not paired" }) },
    }));
    await expect(sink.put({ name: "a.pdf", mimeType: PDF, size: 1 }, bytes("a"))).rejects.toThrow("not paired");
  });

  it.each([
    ["bill", "https://api.freeagent.com/v2/bills/123", "bill"],
    ["explanation", "https://api.freeagent.com/v2/bank_transaction_explanations/123", "bank_transaction_explanation"],
    ["expense", "https://api.freeagent.com/v2/expenses/123", "expense"],
  ] as const)("attaches to a FreeAgent %s with the CLI's attachment shape", async (target, url, key) => {
    const puts: [string, unknown][] = [];
    const freeagent = {
      async putUrl(u: string, body: unknown) {
        puts.push([u, body]);
        return { ok: true };
      },
    };
    const google = drive();
    const result = await transfer(
      fromDrive,
      { kind: "freeagent", target, id: "123" },
      fakeContext({ drive: google.drive, freeagent }),
      { name: "2026-10-03 receipt.pdf" },
    );
    expect(result).toMatchObject({ mode: "streamed", name: "2026-10-03 receipt.pdf", size: 3 });
    expect(puts).toEqual([
      [url, { [key]: { attachment: { data: btoa("abc"), file_name: "2026-10-03 receipt.pdf", content_type: PDF } } }],
    ]);
  });

  it("freeagentAttachmentBody carries a description when given", () => {
    expect(freeagentAttachmentBody("bill", { name: "a.pdf", mimeType: "" }, bytes("a"), "receipt")).toEqual({
      bill: { attachment: { data: btoa("a"), file_name: "a.pdf", content_type: "application/octet-stream", description: "receipt" } },
    });
  });

  it("refuses a FreeAgent attachment over its cap before downloading", async () => {
    const google = drive({ size: FILE_CAPS.freeagentAttachment + 1 });
    await expect(
      transfer(fromDrive, { kind: "freeagent", target: "bill", id: "1" }, fakeContext({ drive: google.drive })),
    ).rejects.toMatchObject({ status: 413 });
    expect(google.names()).not.toContain("download_file_content");
  });
});

describe("freeagent attachments through transfer", () => {
  const attachment = { id: "901", url: "https://api.freeagent.com/v2/attachments/901", file_name: "bill.pdf", content_type: PDF, file_size: 3 };

  it("streams a FreeAgent attachment into a Drive folder", async () => {
    const google = driveServer();
    const freeagent = {
      getAttachment: async () => attachment,
      openAttachment: async () => ({ attachment, body: new Response(bytes("abc")).body! }),
    };
    const result = await transfer(
      { kind: "freeagent-attachment", id: "901" },
      { kind: "drive-folder", parentId: DEST },
      fakeContext({ drive: google.drive, freeagent }),
    );
    expect(result).toMatchObject({ from: "freeagent:attachment/901", to: `drive:folder/${DEST}`, mode: "streamed", ref: "drive:FAKE-new" });
    expect(google.calls[0]!.args.base64Content).toBe(btoa("abc"));
  });

  it("refuses an attachment over the sink's cap before downloading it", async () => {
    let opened = false;
    const freeagent = {
      getAttachment: async () => ({ ...attachment, file_size: FILE_CAPS.whatsappSend + 1 }),
      openAttachment: async () => {
        opened = true;
        throw new Error("must not download");
      },
    };
    await expect(
      transfer({ kind: "freeagent-attachment", id: "901" }, { kind: "wa-send", recipient: "447700900000" }, fakeContext({ freeagent })),
    ).rejects.toMatchObject({ status: 413 });
    expect(opened).toBe(false);
  });

  it("returns the attached record without presigned URLs", async () => {
    const presigned = "https://storage.example.test/a.pdf?X-Amz-Credential=FAKE&X-Amz-Signature=FAKE";
    const freeagent = {
      async putUrl() {
        return {
          bill: {
            url: "https://api.freeagent.com/v2/bills/123",
            is_locked: false,
            attachment: { url: "https://api.freeagent.com/v2/attachments/5", content_src: presigned, content_src_medium: presigned, content_src_small: presigned, file_name: "a.pdf" },
          },
        };
      },
    };
    const sink = makeSink({ kind: "freeagent", target: "bill", id: "123" }, fakeContext({ freeagent }));
    const result = await sink.put({ name: "a.pdf", mimeType: PDF, size: 1 }, bytes("a"));
    expect(JSON.stringify(result)).not.toMatch(/content_src|X-Amz|storage\.example/);
    expect((result.result as { bill: { attachment: unknown } }).bill.attachment).toEqual({
      id: "5",
      url: "https://api.freeagent.com/v2/attachments/5",
      file_name: "a.pdf",
    });
  });

  it("explains a locked-period refusal", async () => {
    const { FreeAgentApiError } = await import("../src/freeagentapi");
    const freeagent = {
      async putUrl() {
        throw new FreeAgentApiError(422, 'FreeAgent API error (status 422): [{"message":"attachable is locked"}]');
      },
    };
    const sink = makeSink({ kind: "freeagent", target: "bill", id: "123" }, fakeContext({ freeagent }));
    await expect(sink.put({ name: "a.pdf", mimeType: PDF, size: 1 }, bytes("a"))).rejects.toThrow(/locked accounting period/);
  });
});
