// Attachments fetched by mail, end to end but for Google and Cloudflare: the
// request goes out through a fake forward, and the mail comes in through the
// real handler, parser and stores.

import { createHash } from "node:crypto";
import PostalMime from "postal-mime";
import { beforeEach, describe, expect, it } from "vitest";
import { dmarcPassed, receiveAttachmentMail } from "../src/attachmentmail";
import type { Env } from "../src/env";
import { StagingArea } from "../src/files/staging";
import { ApprovalPendingError, GoogleMcpError, UNSURE } from "../src/googlemcp";
import { findCode, MailFetch } from "../src/mailfetch";
import type { McpAttachment } from "../src/gmailmcp";
import { VaultStore } from "../src/vaultstore";
import { fakeBucket } from "./r2fake";
import { makeFakeSql } from "./sqlfake";

const USER = "owner@example.test";
const ACCOUNT = "mail@example.test";
const INBOX = "copies@gateway.test";
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const PASS = "mx.cloudflare.net; dkim=pass header.d=example.test; dmarc=pass header.from=example.test; spf=pass";

const PDF = new Uint8Array(200_000).map((_, i) => (i * 31 + (i >> 8)) & 0xff);
const md5 = (data: Uint8Array) => createHash("md5").update(data).digest("hex");
const listed = (...names: string[]): McpAttachment[] =>
  names.map((filename, i) => ({ filename, mimeType: "application/pdf", attachmentId: `FAKE-a${i + 1}` }));

let now: number;
let store: VaultStore;
let stores: Map<string, VaultStore>;
let bucket: ReturnType<typeof fakeBucket>;
let env: Env;
let approval: { id: string; status: string; decidedAt?: number } | null;
let audited: string[];

beforeEach(() => {
  now = Date.UTC(2027, 1, 2);
  store = new VaultStore(makeFakeSql());
  stores = new Map([
    ["other@example.test", new VaultStore(makeFakeSql())],
    [USER, store],
  ]);
  bucket = fakeBucket();
  approval = null;
  audited = [];
  env = {
    ATTACHMENT_ADDRESS: INBOX,
    ALLOWED_EMAILS: [...stores.keys()].join(","),
    TRANSIT_BUCKET: bucket.bucket,
    USER_VAULT: { idFromName: (name: string) => name, get: (id: string) => stores.get(id) },
  } as unknown as Env;
});

interface MailOptions {
  auth?: string[];
  from?: string;
  to?: string;
  files?: { name: string; data: Uint8Array }[];
  extraHeaders?: string[];
}

function mail(text: string, { auth = [PASS], from = `Owner <${ACCOUNT}>`, files = [{ name: "c.pdf", data: PDF }], extraHeaders = [] }: MailOptions = {}) {
  const lines = [
    ...auth.map((value) => `Authentication-Results: ${value}`),
    ...extraHeaders,
    `From: ${from}`,
    `To: ${INBOX}`,
    "Subject: Fwd: Contract",
    "MIME-Version: 1.0",
    'Content-Type: multipart/mixed; boundary="b"',
    "",
    "--b",
    "Content-Type: text/plain; charset=utf-8",
    "",
    text,
    ...files.flatMap(({ name, data }) => [
      "--b",
      `Content-Type: application/pdf; name="${name}"`,
      `Content-Disposition: attachment; filename="${name}"`,
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(data).toString("base64").replace(/.{76}/g, "$&\r\n"),
    ]),
    "--b--",
    "",
  ];
  return lines.join("\r\n");
}

async function deliver(raw: string, to = INBOX): Promise<string | null> {
  let rejected: string | null = null;
  await receiveAttachmentMail(
    { to, raw: new Response(raw).body!, setReject: (reason: string) => void (rejected = reason) } as never,
    env,
    () => now,
  );
  return rejected;
}

/** A Gmail whose forwards arrive at once, unless `onForward` does something else. */
function setup(attachments = listed("c.pdf"), onForward?: (text: string) => Promise<unknown>) {
  const forwards: { messageId: string; to: string; text: string }[] = [];
  const gmail = {
    attachments: async () => attachments,
    forward: async (messageId: string, to: string, text: string) => {
      forwards.push({ messageId, to, text });
      return onForward ? onForward(text) : deliver(mail(text));
    },
  };
  const fetcher = (address: string | undefined = INBOX) =>
    new MailFetch({
      vault: store,
      staging: new StagingArea(bucket.bucket, USER, () => now),
      approvals: { get: async () => approval as never },
      approvalsUrl: "https://gateway.test/manage/approvals",
      account: ACCOUNT,
      address,
      sent: async (messageId) => void audited.push(messageId),
      now: () => now,
      sleep: async (ms) => void (now += ms),
    });
  const get = (id = "FAKE-a1", messageId = "FAKE-m1") => fetcher().attachment(gmail, messageId, id);
  const read = async (id: string) => new Uint8Array(await new Response((await fetcher().open(id)).body as BodyInit).arrayBuffer());
  return { gmail, forwards, fetcher, get, read };
}

describe("fetching", () => {
  it("returns the file byte for byte, and says what was sent", async () => {
    const { forwards, get, read } = setup();
    const file = await get();
    expect(file).toMatchObject({ name: "c.pdf", mimeType: "application/pdf", size: PDF.length, origin: `google-mcp:${ACCOUNT}` });
    expect(md5(await read(file.id))).toBe(md5(PDF));
    expect(forwards).toEqual([{ messageId: "FAKE-m1", to: INBOX, text: expect.stringMatching(/^gateway-copy-[0-9a-f]{32}\n/) }]);
    expect(audited).toEqual(["FAKE-m1"]);
  });

  it("the vault never holds the code itself", async () => {
    const { forwards, get } = setup(undefined, async () => {});
    await get().catch(() => {});
    const code = findCode(forwards[0]!.text)!;
    expect(store.getMailFetch(code)).toBeNull();
    expect(store.getMailFetch(createHash("sha256").update(code).digest("hex"))).not.toBeNull();
  });

  it("one mail serves every attachment of the message, for days", async () => {
    const two = [{ name: "c.pdf", data: PDF }, { name: "d.pdf", data: PDF.slice(0, 10) }];
    const { forwards, get } = setup(listed("c.pdf", "d.pdf"), (text) => deliver(mail(text, { files: two })));
    expect((await get("FAKE-a2")).size).toBe(10);
    now += 5 * DAY;
    expect((await get("FAKE-a1")).size).toBe(PDF.length);
    expect(forwards).toHaveLength(1);
    now += 2 * DAY;
    await get("FAKE-a1");
    expect(forwards).toHaveLength(2);
  });

  it("tells files of the same name apart by their order", async () => {
    const twins = [{ name: "c.pdf", data: PDF }, { name: "c.pdf", data: PDF.slice(0, 7) }];
    const { get } = setup(listed("c.pdf", "c.pdf"), (text) => deliver(mail(text, { files: twins })));
    expect((await get("FAKE-a1")).size).toBe(PDF.length);
    expect((await get("FAKE-a2")).size).toBe(7);
  });

  it("does not hand over some other file when the one asked for is missing", async () => {
    const { get } = setup(listed("c.pdf", "d.pdf"));
    await expect(get("FAKE-a2")).rejects.toThrow(/without "d.pdf"/);
  });

  it("an unknown attachment, or a gateway without the address, sends nothing", async () => {
    const { forwards, gmail, get, fetcher } = setup(listed("c.pdf", "d.pdf"));
    await expect(get("FAKE-other")).rejects.toMatchObject({ status: 404 });
    env.ATTACHMENT_ADDRESS = undefined;
    await expect(fetcher("").attachment(gmail, "FAKE-m1", "FAKE-a1")).rejects.toMatchObject({ status: 501 });
    expect(forwards).toHaveLength(0);
  });
});

describe("a mail that is late or lost", () => {
  it("is waited for, then picked up by the next call without a second mail", async () => {
    let late = "";
    const { forwards, get } = setup(undefined, async (text) => void (late = text));
    await expect(get()).rejects.toMatchObject({ status: 504, message: expect.stringMatching(/not be sent twice/) });
    expect(await deliver(mail(late))).toBeNull();
    expect((await get()).size).toBe(PDF.length);
    expect(forwards).toHaveLength(1);
  });

  it("is asked for again after 10 minutes", async () => {
    const { forwards, get } = setup(undefined, async () => {});
    await expect(get()).rejects.toMatchObject({ status: 504 });
    now += 11 * MINUTE;
    await expect(get()).rejects.toMatchObject({ status: 504 });
    expect(forwards).toHaveLength(2);
  });

  it("a forward that failed leaves no request; one that may have gone keeps it", async () => {
    let error = "Google said no";
    const { forwards, get } = setup(undefined, async () => {
      throw new GoogleMcpError(error);
    });
    await expect(get()).rejects.toThrow("Google said no");
    error = UNSURE;
    await expect(get()).rejects.toThrow(UNSURE);
    await expect(get()).rejects.toMatchObject({ status: 504 });
    expect(forwards).toHaveLength(2);
  });
});

describe("when Google wants the owner's approval", () => {
  let text = "";
  const held = () =>
    setup(undefined, async (body) => {
      text = body;
      approval = { id: "FAKE-approval", status: "waiting" };
      throw new ApprovalPendingError("FAKE-approval", "https://gateway.test/manage/approvals");
    });

  it("repeats the same pending approval, then waits for the mail once it is given", async () => {
    const { forwards, get } = held();
    await expect(get()).rejects.toBeInstanceOf(ApprovalPendingError);
    now += 2 * DAY;
    await expect(get()).rejects.toBeInstanceOf(ApprovalPendingError);
    approval = { id: "FAKE-approval", status: "done", decidedAt: now };
    expect(await deliver(mail(text))).toBeNull();
    expect((await get()).size).toBe(PDF.length);
    expect(forwards).toHaveLength(1);
  });

  it("a refusal is reported, not worked around", async () => {
    const { forwards, get } = held();
    await expect(get()).rejects.toBeInstanceOf(ApprovalPendingError);
    approval = { id: "FAKE-approval", status: "refused", decidedAt: now };
    await expect(get()).rejects.toMatchObject({ status: 403 });
    expect(forwards).toHaveLength(1);
  });

  it("an expired one may be asked for again", async () => {
    const { forwards, get } = held();
    await expect(get()).rejects.toBeInstanceOf(ApprovalPendingError);
    approval = { id: "FAKE-approval", status: "expired" };
    await expect(get()).rejects.toBeInstanceOf(ApprovalPendingError);
    expect(forwards).toHaveLength(2);
  });
});

describe("mail that must not get in", () => {
  /** Opens a request, delivers one mail for it, and says what became of both. */
  async function attempt(options: MailOptions & { text?: (real: string) => string }, to?: string) {
    let real = "";
    const { get } = setup(undefined, async (text) => void (real = text));
    await get().catch(() => {});
    const rejected = await deliver(mail((options.text ?? ((t) => t))(real), options), to);
    return { rejected, staged: bucket.objects.size, real, get };
  }

  it.each<[string, MailOptions & { text?: (real: string) => string }]>([
    ["no code", { text: () => "hello" }],
    ["a code nobody asked for", { text: () => `gateway-copy-${"0".repeat(32)}` }],
    ["DMARC failed", { auth: ["mx.cloudflare.net; dkim=pass; dmarc=fail; spf=pass"] }],
    ["no DMARC result", { auth: ["mx.cloudflare.net; dkim=pass; spf=pass"] }],
    ["no results at all", { auth: [] }],
    ["another server's results", { auth: [PASS.replace("mx.cloudflare.net", "mx.evil.test")] }],
    ["a forged pass below the real failure", { auth: ["mx.cloudflare.net; dmarc=fail", PASS] }],
    ["another sender", { from: "Eve <eve@evil.test>" }],
    ["the account only as a display name", { from: `"${ACCOUNT}" <eve@evil.test>` }],
    ["two From headers", { extraHeaders: ["From: eve@evil.test"] }],
  ])("%s", async (_name, options) => {
    expect(await attempt(options)).toMatchObject({ rejected: "not accepted", staged: 0 });
  });

  it("another recipient", async () => {
    expect(await attempt({}, "else@gateway.test")).toMatchObject({ rejected: "not accepted", staged: 0 });
  });

  it("a code that was used, or whose account is unlinked", async () => {
    const { rejected, staged, real } = await attempt({});
    expect([rejected, staged]).toEqual([null, 1]);
    expect(await deliver(mail(real))).toBe("not accepted");
    expect(bucket.objects.size).toBe(1);

    const second = setup(undefined, async (text) => void (late = text));
    let late = "";
    await second.get("FAKE-a1", "FAKE-m2").catch(() => {});
    store.deleteAccount("google-mcp", ACCOUNT);
    expect(await deliver(mail(late))).toBe("not accepted");
    expect(bucket.objects.size).toBe(1);
  });

  it("the agent is told why, once, and may then ask again", async () => {
    const { get } = await attempt({ from: "alias@example.test" });
    await expect(get()).rejects.toThrow(/ATTACHMENT_SENDERS/);
    await expect(get()).rejects.toMatchObject({ status: 504 });
  });

  it("an address in ATTACHMENT_SENDERS is let in", async () => {
    env.ATTACHMENT_SENDERS = "Alias@example.test, b@example.test";
    expect(await attempt({ from: "alias@example.test" })).toMatchObject({ rejected: null, staged: 1 });
  });

  it("when one file cannot be staged none is kept, and the agent hears why", async () => {
    let real = "";
    const { get } = setup(undefined, async (text) => void (real = text));
    await get().catch(() => {});
    const files = [{ name: "a.pdf", data: PDF }, { name: "x".repeat(5000), data: PDF }];
    expect(await deliver(mail(real, { files }))).toBe("not accepted");
    expect(bucket.objects.size).toBe(0);
    await expect(get()).rejects.toThrow(/too long/);
  });
});

describe("dmarcPassed", () => {
  const check = async (...auth: string[]) => dmarcPassed((await PostalMime.parse(mail("x", { auth, files: [] }))).headers);

  it.each([
    [PASS, true],
    ["mx.cloudflare.net 1; dmarc=pass (p=none; dis=none) header.from=example.test", true],
    ["mx.cloudflare.net; dmarc=passed", false],
    ["mx.cloudflare.net; dmarc=pass; dmarc=fail", false],
    ['mx.cloudflare.net; spf=fail smtp.mailfrom="x; dmarc=pass"; dmarc=fail', false],
    ["mx.cloudflare.net; spf=fail (x; dmarc=pass ); dkim=none", false],
    ["mx.cloudflare.net; spf=fail (x (y); dmarc=pass ); dkim=none", false],
    ["mx.cloudflare.net; spf=fail (x; dmarc=pass", false],
    ["mx.evil.test (mx.cloudflare.net); dmarc=pass", false],
    ["mx.cloudflare.net.evil.test; dmarc=pass", false],
  ])("%s → %s", async (value, passed) => expect(await check(value)).toBe(passed));
});
