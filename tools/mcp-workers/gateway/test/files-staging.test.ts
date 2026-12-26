// The staging area: what it keeps, for whom and for how long, and what
// happens to a staged file when it is filed or its account is unlinked.

import { describe, expect, it, vi } from "vitest";
import { signToken } from "../src/crypto";
import type { Env } from "../src/env";
import { accountOrigin, newStagedId, StagingArea } from "../src/files/staging";
import { transfer } from "../src/files/transfer";
import { FILE_CAPS, FileError } from "../src/files/types";
import { handleManage } from "../src/manage";
import { bytes, fakeContext, fakeGoogle, fakeVault, text, type GCall } from "./files-fake";
import { fakeBucket } from "./r2fake";

const PDF = "application/pdf";
const OWNER = "owner@example.test";
const DAY = 24 * 60 * 60 * 1000;
const ABC_MD5 = "900150983cd24fb0d6963f7d28e17f72";
const abc = { name: "scan.pdf", mimeType: PDF, size: 3 };
const read = async (body: ReadableStream<Uint8Array>) => text(new Uint8Array(await new Response(body).arrayBuffer()));

function area(owner = OWNER, r2 = fakeBucket()) {
  const clock = { now: 1_800_000_000_000 };
  return { ...r2, clock, staging: new StagingArea(r2.bucket, owner, () => clock.now) };
}

describe("StagingArea", () => {
  it("gives back the same bytes, name and type, with their checksum", async () => {
    const { staging } = area();
    const id = newStagedId();
    const meta = { name: "Überweisung – 收据 100%.pdf", mimeType: PDF, size: 3 };
    await staging.put(id, meta, new Response("abc").body!, "google:a+b@example.test");
    const { file, body } = await staging.open(id);
    expect(file).toMatchObject({ ...meta, id, md5: ABC_MD5, origin: "google:a+b@example.test" });
    expect(await read(body)).toBe("abc");
  });

  it.each([
    ["short", 4],
    ["long", 2],
  ])("keeps nothing of a %s body", async (_what, size) => {
    const { staging, objects } = area();
    await expect(staging.put(newStagedId(), { ...abc, size }, new Response("abc").body!)).rejects.toMatchObject({ status: 502 });
    expect(objects.size).toBe(0);
  });

  it("keeps nothing of a body that breaks off, and says nothing about why", async () => {
    const { staging, objects } = area();
    const broken = new ReadableStream<Uint8Array>({ pull: (c) => c.error(new Error("socket detail")) });
    const err = await staging.put(newStagedId(), abc, broken).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(FileError);
    expect((err as Error).message).not.toContain("socket detail");
    expect(objects.size).toBe(0);
  });

  it("is invisible to every other owner", async () => {
    const r2 = fakeBucket();
    const mine = area("a@example.test", r2).staging;
    const theirs = area("a@example.test.other", r2).staging;
    const id = newStagedId();
    await mine.put(id, abc, bytes("abc"), "google:x");
    await expect(theirs.stat(id)).rejects.toMatchObject({ status: 404 });
    await expect(theirs.open(id)).rejects.toMatchObject({ status: 404 });
    await theirs.delete(id);
    expect(await theirs.deleteFrom("google:x")).toBe(0);
    expect((await mine.stat(id)).size).toBe(3);
    // But one owner's capitals are the same owner.
    expect((await area(" A@Example.test", r2).staging.stat(id)).size).toBe(3);
  });

  it("refuses to be built for nobody", () => {
    expect(() => area("  ")).toThrow();
  });

  it("refuses a file from the moment it expires, though the bucket still holds it", async () => {
    const { staging, clock, objects } = area();
    const id = newStagedId();
    await staging.put(id, abc, bytes("abc"));
    clock.now += 7 * DAY - 1;
    expect((await staging.stat(id)).size).toBe(3);
    clock.now += 1;
    expect(objects.size).toBe(1);
    await expect(staging.open(id)).rejects.toMatchObject({ status: 404 });
    expect(objects.size).toBe(0);
  });

  it.each(["text/html\r\nset-cookie: x=1", "nonsense", ""])("stores the type %j as generic bytes", async (mimeType) => {
    const { staging } = area();
    expect((await staging.put(newStagedId(), { ...abc, mimeType }, bytes("abc"))).mimeType).toBe("application/octet-stream");
  });

  it("refuses a name R2 could not store, and one that is not text", async () => {
    const { staging } = area();
    for (const name of ["é".repeat(1000), "\ud800.pdf"]) {
      await expect(staging.put(newStagedId(), { ...abc, name }, bytes("abc"))).rejects.toMatchObject({ status: 400 });
    }
  });

  it("deletes one account's files across pages and leaves the rest", async () => {
    const { staging, objects } = area();
    for (let i = 0; i < 5; i++) await staging.put(newStagedId(), abc, bytes("abc"), "google:gone@example.test");
    const kept = [newStagedId(), newStagedId()];
    await staging.put(kept[0]!, abc, bytes("abc"), "google:kept@example.test");
    await staging.put(kept[1]!, abc, bytes("abc"));
    expect(await staging.deleteFrom("google:gone@example.test")).toBe(5);
    expect([...objects.keys()].map((key) => key.split("/").pop()).sort()).toEqual([...kept].sort());
  });
});

/** A Drive that accepts uploads and reports `md5` for them. */
const uploads = (md5: string | undefined) =>
  fakeGoogle((c: GCall) => {
    if (c.op === "startResumableUpload") return "https://upload.example.test/session";
    if (c.op === "uploadToSession") return { id: "FAKEfiled01", name: "scan.pdf", size: String(c.bytes!.byteLength), ...(md5 && { md5Checksum: md5 }) };
    throw new Error(`unexpected ${c.op} ${c.url}`);
  });

describe("filing a staged file into Drive", () => {
  async function file(md5: string | undefined, parentId = "FAKEpara01") {
    const { staging, objects, bucket } = area();
    const id = newStagedId();
    await staging.put(id, abc, bytes("abc"), "google:first@example.test");
    const drive = uploads(md5);
    const ctx = fakeContext({ drive: drive.client, staging });
    const run = transfer({ kind: "transit", id }, { kind: "drive-folder", parentId }, ctx, { name: "2026-12-26 scan.pdf" });
    return { run, id, objects, drive, bucket, staging };
  }

  it("uploads it, then removes the staged copy once Drive has the same bytes", async () => {
    const { run, objects, drive } = await file(ABC_MD5);
    expect(await run).toMatchObject({ mode: "moved", ref: "drive:FAKEfiled01" });
    expect(drive.calls[0]!.body).toEqual({ name: "2026-12-26 scan.pdf", mimeType: PDF, parents: ["FAKEpara01"] });
    expect(text(drive.calls[1]!.bytes!)).toBe("abc");
    expect(objects.size).toBe(0);
  });

  it("keeps the staged copy and fails when Drive's bytes differ", async () => {
    const { run, objects } = await file("0".repeat(32));
    await expect(run).rejects.toThrow(/different content.*still staged/);
    expect(objects.size).toBe(1);
  });

  it("keeps the staged copy when Drive reports no checksum", async () => {
    const { run, objects } = await file(undefined);
    expect(await run).toMatchObject({ mode: "streamed", ref: "drive:FAKEfiled01" });
    expect(objects.size).toBe(1);
  });

  it("still reports the filing when only the clean-up fails", async () => {
    const { run, bucket } = await file(ABC_MD5);
    bucket.delete = async () => {
      throw new Error("R2 is down");
    };
    expect(await run).toMatchObject({ mode: "streamed", ref: "drive:FAKEfiled01" });
  });

  it("copies within staging without ending the first copy, and keeps its origin", async () => {
    const { run, id, objects, staging } = await file(ABC_MD5, "_Transit");
    const { ref, mode } = await run;
    expect(mode).toBe("streamed");
    expect(objects.size).toBe(2);
    const copy = ref!.slice("transit:".length);
    expect(copy).not.toBe(id);
    expect((await staging.stat(copy)).origin).toBe("google:first@example.test");
  });

  it("leaves the staged copy alone when it goes anywhere but Drive", async () => {
    const { staging, objects } = area();
    const id = newStagedId();
    await staging.put(id, abc, bytes("abc"));
    const whatsapp = { sendFile: async () => ({ ok: true, messageId: "FAKEOUT" }) };
    await transfer({ kind: "transit", id }, { kind: "wa-send", recipient: "447700900000" }, fakeContext({ staging, whatsapp }));
    expect(objects.size).toBe(1);
  });
});

describe("staging a file", () => {
  const drive = () =>
    fakeGoogle((c: GCall) =>
      c.op === "getStream" ? bytes("abc") : { id: "FAKEfile01", name: "scan.pdf", mimeType: PDF, size: "3", parents: [] },
    );
  const from = { kind: "drive" as const, fileId: "FAKEfile01" };
  const to = { kind: "drive-folder" as const, parentId: "_Transit" };

  it("records the account it came from", async () => {
    const { staging } = area();
    const ctx = fakeContext({ drive: drive().client, staging, origin: async (service, account) => `google:${service}/${account ?? "default"}` });
    const { ref } = await transfer(from, to, ctx);
    expect((await staging.stat(ref!.slice(8))).origin).toBe("google:drive/default");
  });

  it("keeps nothing when that account cannot be named", async () => {
    const { staging, objects } = area();
    const ctx = fakeContext({
      drive: drive().client,
      staging,
      origin: async () => {
        throw new FileError(404, "no such account");
      },
    });
    await expect(transfer(from, to, ctx)).rejects.toThrow("no such account");
    expect(objects.size).toBe(0);
  });

  it("refuses a file over the staging cap before downloading it", async () => {
    const big = fakeGoogle(() => ({ id: "FAKEbig", name: "big.zip", mimeType: "application/zip", size: String(FILE_CAPS.transit + 1), parents: [] }));
    await expect(transfer(from, to, fakeContext({ drive: big.client }))).rejects.toMatchObject({ status: 413 });
    expect(big.calls.some((c) => c.op === "getStream")).toBe(false);
  });

  it("refuses an account on _Transit, even from a tool that skips the ref parser", async () => {
    await expect(transfer(from, { ...to, account: "x@example.test" }, fakeContext({ drive: drive().client }))).rejects.toMatchObject({ status: 400 });
  });
});

describe("unlinking an account on /manage", () => {
  async function unlink(break_ = false) {
    const store = fakeVault();
    store.putAccount("google", "gone@example.test", "undecryptable", []);
    store.putAccount("google", "kept@example.test", "undecryptable", []);
    const { staging, bucket, objects } = area();
    await staging.put(newStagedId(), abc, bytes("abc"), accountOrigin("google", "gone@example.test"));
    await staging.put(newStagedId(), abc, bytes("abc"), accountOrigin("google", "kept@example.test"));
    if (break_) {
      bucket.list = async () => {
        throw new Error("R2 is down");
      };
    }
    const env = {
      ALLOWED_EMAILS: OWNER,
      COOKIE_SECRET: "fake-cookie-secret",
      VAULT_KEY: btoa("0".repeat(32)),
      TRANSIT_BUCKET: bucket,
      USER_VAULT: { idFromName: (name: string) => name, get: () => store },
    } as unknown as Env;
    vi.stubGlobal("fetch", async () => new Response(""));
    const session = await signToken(env.COOKIE_SECRET, { kind: "session", email: OWNER, exp: Date.now() + 60_000 });
    const url = new URL("https://gw.example.test/manage/accounts");
    const response = await handleManage(
      new Request(url, {
        method: "POST",
        headers: { cookie: `gateway_session=${session}` },
        body: new URLSearchParams({ action: "unlink", service: "google", label: "gone@example.test" }),
      }),
      env,
      url,
    );
    vi.unstubAllGlobals();
    return { response, objects, labels: store.listAccounts().map((a) => a.label) };
  }

  it("deletes what was staged from it, and only that", async () => {
    const { response, objects, labels } = await unlink();
    expect(response.status).toBe(303);
    expect(labels).toEqual(["kept@example.test"]);
    expect([...objects.values()].map((o) => decodeURIComponent(o.customMetadata.origin!))).toEqual(["google:kept@example.test"]);
  });

  it("still unlinks, and says so, when the staged files cannot be reached", async () => {
    const { response, labels } = await unlink(true);
    expect(response.status).toBe(502);
    expect(await response.text()).toContain("The account is unlinked, but files staged from it could not be deleted");
    expect(labels).toEqual(["kept@example.test"]);
  });
});
