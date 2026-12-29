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

function gmail(opts: { only?: string[]; expired?: boolean; status?: number } = {}) {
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
      const wanted = /^From: (.*)\r$/m.exec(body)![1]!;
      state.from = !opts.only || opts.only.some((a) => wanted.includes(a)) ? wanted : "Ann <default@example.test>";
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
        { mimeType: "image/png", filename: "", body: { attachmentId: "FAKE-b", size: 7 } },
      ],
    };
    return Response.json({ id: "FAKE-d1", message: { ...message, payload } });
  };
  const followed: string[][] = [];
  // Google's server: an update puts the default sender on the draft.
  const mcp = {
    callTool: async (_service: string, name: string) => {
      if (name === "update_draft" || name === "create_draft") state.from = "Ann <default@example.test>";
      return { id: "FAKE-d1", messageId: state.messageId, sender: /<(.*)>/.exec(state.from)![1], raw: "RnJvbTog" };
    },
  };
  const rest = new DraftRest({ token: async () => "old", invalidate: async () => "fresh" }, fetcher as never);
  const client = new GmailMcp(mcp as never, undefined, {
    follow: async (...args: string[]) => void followed.push(args),
    find: async () => null,
    load: async () => [],
    save: async () => true,
  } as never, rest);
  const handlers = new Map<string, (args: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>>();
  const register = { registerTool: (name: string, _config: unknown, handler: never) => handlers.set(name, handler) };
  registerGmailReadTools(register as never, async () => client);
  registerGmailWriteTools(register as never, async () => client, (async () => ({})) as never, fakeContext({}));
  const call = async (name: string, args: Record<string, string>) => {
    const { content, isError } = await handlers.get(name)!({ draft_id: "FAKE-d1", ...args });
    return { isError: isError === true, text: content[0]!.text };
  };
  return { requests, followed, state, call };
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
      attachments: [
        { filename: "a.pdf", mimeType: "application/pdf", size: 5 },
        { filename: "(unnamed)", mimeType: "image/png", size: 7 },
      ],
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

describe("gmail_create_draft with a sender", () => {
  const draft = { to: "a@example.test", subject: "S", body: "B" };

  it("gives the draft that sender", async () => {
    const t = gmail();
    const { text } = await t.call("gmail_create_draft", { ...draft, from: "new@example.test" });
    expect(t.state.from).toBe("Ann <new@example.test>");
    expect(JSON.parse(text)).toMatchObject({ from: "new@example.test", message: { id: "FAKE-m2" } });
  });

  it("makes no REST call for the default sender, or for none", async () => {
    const t = gmail();
    await t.call("gmail_create_draft", { ...draft, from: "Default@example.test" });
    await t.call("gmail_create_draft", draft);
    expect(t.requests).toEqual([]);
  });

  it("reports a refused sender as a note, so that nobody creates the draft twice", async () => {
    const { text, isError } = await gmail({ only: ["default@example.test"] }).call("gmail_create_draft", { ...draft, from: "new@example.test" });
    expect(isError).toBe(false);
    expect(JSON.parse(text).from).toBeUndefined();
    expect(JSON.parse(text).senderNote).toContain("Do not create it again");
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

  it("is an error when Gmail refuses the address, and the old sender stays", async () => {
    const t = gmail({ only: ["old@example.test"] });
    const { text, isError } = await t.call("gmail_set_draft_from", { from: "new@example.test" });
    expect(isError).toBe(true);
    expect(text).toContain("The draft's sender is Ann <old@example.test>");
    expect(t.state.from).toBe("Ann <old@example.test>");
  });

  it("outlasts a later change to the draft", async () => {
    const t = gmail();
    const { text } = await t.call("gmail_update_draft", { body: "B" });
    expect(t.state.from).toBe("Ann <old@example.test>");
    expect(JSON.parse(text)).toMatchObject({ message: { id: "FAKE-m2" } });
    expect(JSON.parse(text).senderNote).toBeUndefined();
  });

  it("says so when a change lost it for good, without calling the change a failure", async () => {
    const { text, isError } = await gmail({ status: 500 }).call("gmail_update_draft", { body: "B" });
    expect(isError).toBe(false);
    expect(JSON.parse(text).senderNote).toContain("old@example.test");
  });

  it.each(["", "a@example.test, b@example.test", "nobody"])("refuses %j without a request", async (from) => {
    const t = gmail();
    expect((await t.call("gmail_set_draft_from", { from })).isError).toBe(true);
    expect(t.requests).toEqual([]);
  });
});

describe("a draft's files", () => {
  const part = (headers: string, data: string) => `--b\r\n${headers}\r\nContent-Transfer-Encoding: base64\r\n\r\n${btoa(data)}\r\n`;
  const PNG = 'Content-Type: image/png; name="p.png"\r\nContent-Disposition: attachment; filename="p.png"\r\nContent-ID: <c1>';
  const files = (html: string, ...parts: string[]) => {
    const raw = `From: a@example.test\r\nContent-Type: multipart/mixed; boundary=b\r\n\r\n${part("Content-Type: text/html", html)}${parts.join("")}--b--\r\n`;
    const fetcher = async () => Response.json({ message: { id: "FAKE-m1", raw: toBase64Url(raw) } });
    return new DraftRest({ token: async () => "t", invalidate: async () => "t" }, fetcher as never).files("FAKE-d1");
  };

  it("come with their bytes; Gmail's Content-ID on one does not make it part of the text", async () => {
    const mail = 'Content-Type: message/rfc822; name="old.eml"\r\nContent-Disposition: attachment; filename="old.eml"';
    const { messageId, files: found } = await files("<p>Hi</p>", part(PNG, "\x89PNG\x00\xff"), part(mail, "Subject: x\r\n\r\nold"));
    expect(messageId).toBe("FAKE-m1");
    expect(found.map((f) => [f.filename, atob(f.base64)])).toEqual([["p.png", "\x89PNG\x00\xff"], ["old.eml", "Subject: x\r\n\r\nold"]]);
  });

  it("are refused when one is a picture inside the text", async () => {
    await expect(files('<img src="cid:c1">', part(PNG, "x"))).rejects.toThrow(/picture inside its text/);
  });
});
