// The two REST calls on drafts. What matters: changing the sender changes
// nothing else, byte for byte, and Gmail ignoring the address is not success.

import { describe, expect, it } from "vitest";
import { DraftRest, withFrom } from "../src/draftrest";
import { registerGmailReadTools, registerGmailWriteTools } from "../src/gmail";
import { GmailMcp } from "../src/gmailmcp";
import { bytesToBase64, toBase64Url } from "../src/mime";
import { fakeContext } from "./files-fake";

const latin = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0));
const str = (b: Uint8Array) => Array.from(b, (c) => String.fromCharCode(c)).join("");
const change = (message: string, address = "new@example.test") => {
  const [head, rest] = withFrom(latin(message), address);
  return head + str(rest);
};
const REST = "To: a@example.test\r\nBcc: b@example.test\r\n\r\nFrom: not a header\r\n\xff\x00\xe9";

describe("withFrom", () => {
  it.each([
    ["a plain one", "From: old@example.test\r\n", "From: <new@example.test>\r\n"],
    ["a name", 'From: "Doe, Ann" <old@example.test>\r\n', 'From: "Doe, Ann" <new@example.test>\r\n'],
    ["an encoded, folded name", "From: =?UTF-8?B?w4RubmE=?=\r\n <old@example.test>\r\n", "From: =?UTF-8?B?w4RubmE=?= <new@example.test>\r\n"],
    ["any case", "from: old@example.test\r\n", "From: <new@example.test>\r\n"],
    ["none", "", "From: <new@example.test>\r\n"],
    ["a $ in the name", "From: $& $1 <old@example.test>\r\n", "From: $& $1 <new@example.test>\r\n"],
  ])("replaces %s and nothing else", (_what, before, after) => {
    expect(change(`${before}${REST}`)).toBe(`${after}${REST}`);
    expect(change(`Subject: S\r\n${before}${REST}`)).toBe(before ? `Subject: S\r\n${after}${REST}` : `${after}Subject: S\r\n${REST}`);
  });
});

function gmail(opts: { ignores?: boolean; expired?: boolean; status?: number } = {}) {
  const state = { from: "Ann <old@example.test>", messageId: "FAKE-m1" };
  const requests: { method: string; url: string; token: string; body: string }[] = [];
  const raw = () => `From: ${state.from}\r\n${REST}`;
  const fetcher = async (url: string, init: RequestInit = {}) => {
    const token = (init.headers as Record<string, string>).authorization!;
    const body = init.body ? str(new Uint8Array(await (init.body as Blob).arrayBuffer())) : "";
    requests.push({ method: init.method ?? "GET", url, token, body });
    if (opts.expired && token === "Bearer old") return new Response("{}", { status: 401 });
    if (opts.status) return Response.json({ error: { message: "Said by Gmail" } }, { status: opts.status });
    if (init.method === "PUT") {
      if (!opts.ignores) state.from = /^From: (.*)\r$/m.exec(body)![1]!;
      state.messageId = "FAKE-m2";
      return Response.json({ id: "FAKE-d1", message: { id: state.messageId } });
    }
    const message = { id: state.messageId, threadId: "FAKE-t1" };
    if (url.endsWith("format=raw")) {
      return Response.json({ id: "FAKE-d1", message: { ...message, raw: bytesToBase64(latin(raw())).replace(/\+/g, "-").replace(/\//g, "_") } });
    }
    const payload = {
      mimeType: "multipart/mixed",
      headers: [["From", state.from], ["To", "a@example.test"], ["Bcc", "b@example.test"], ["Subject", "S"]].map(([name, value]) => ({ name, value })),
      parts: [
        { mimeType: "multipart/alternative", filename: "", parts: [
          { mimeType: "text/plain", filename: "", body: { data: toBase64Url("Héllo") } },
          { mimeType: "text/html", filename: "", body: { data: toBase64Url("<p>Héllo</p>") } },
        ] },
        { mimeType: "application/pdf", filename: "a.pdf", body: { attachmentId: "FAKE-a", size: 5 } },
      ],
    };
    return Response.json({ id: "FAKE-d1", message: { ...message, payload } });
  };
  const followed: string[][] = [];
  const rest = new DraftRest({ token: async () => "old", invalidate: async () => "fresh" }, fetcher as never);
  const client = new GmailMcp({} as never, undefined, { follow: async (...args: string[]) => void followed.push(args) } as never, rest);
  const handlers = new Map<string, (args: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>>();
  const register = { registerTool: (name: string, _config: unknown, handler: never) => handlers.set(name, handler) };
  registerGmailReadTools(register as never, async () => client);
  registerGmailWriteTools(register as never, async () => client, (async () => ({})) as never, fakeContext({}));
  const call = async (name: string, args: Record<string, string>) => {
    const { content, isError } = await handlers.get(name)!({ draft_id: "FAKE-d1", ...args });
    return { isError: isError === true, text: content[0]!.text };
  };
  return { requests, followed, call };
}

describe("gmail_get_draft", () => {
  it("shows the sender, the text and the files", async () => {
    const { text } = await gmail().call("gmail_get_draft", {});
    expect(JSON.parse(text)).toMatchObject({
      id: "FAKE-d1",
      message: { id: "FAKE-m1", threadId: "FAKE-t1" },
      from: "Ann <old@example.test>",
      bcc: "b@example.test",
      body: "Héllo",
      bodyMimeType: "text/plain",
      attachments: [{ filename: "a.pdf", mimeType: "application/pdf", size: 5 }],
    });
  });

  it("asks once more with a fresh token, and says so when the draft is gone", async () => {
    const expired = gmail({ expired: true });
    expect((await expired.call("gmail_get_draft", {})).isError).toBe(false);
    expect(expired.requests.map((r) => r.token)).toEqual(["Bearer old", "Bearer fresh"]);
    expect((await gmail({ status: 404 }).call("gmail_get_draft", {})).text).toContain("was not found");
    expect((await gmail({ status: 403 }).call("gmail_get_draft", {})).text).toContain("Said by Gmail");
  });
});

describe("gmail_set_draft_from", () => {
  it("saves the same message with the new sender, in its thread, and keeps the file record", async () => {
    const t = gmail();
    const { text, isError } = await t.call("gmail_set_draft_from", { from: "new@example.test" });
    expect(isError).toBe(false);
    expect(JSON.parse(text).from).toBe("Ann <new@example.test>");
    const put = t.requests.find((r) => r.method === "PUT")!;
    expect(put.body).toContain(`\r\n\r\nFrom: Ann <new@example.test>\r\n${REST}\r\n--`);
    expect(put.body).toContain('"threadId":"FAKE-t1"');
    expect(t.followed).toEqual([["FAKE-d1", "FAKE-m1", "FAKE-m2"]]);
    expect(t.requests.every((r) => new URL(r.url).pathname.endsWith("/users/me/drafts/FAKE-d1"))).toBe(true);
  });

  it("is an error when Gmail keeps its own choice", async () => {
    const { text, isError } = await gmail({ ignores: true }).call("gmail_set_draft_from", { from: "new@example.test" });
    expect(isError).toBe(true);
    expect(text).toContain("Send mail as");
  });

  it.each(["", "a@example.test, b@example.test", "nobody"])("refuses %j without a request", async (from) => {
    const t = gmail();
    expect((await t.call("gmail_set_draft_from", { from })).isError).toBe(true);
    expect(t.requests).toEqual([]);
  });
});
