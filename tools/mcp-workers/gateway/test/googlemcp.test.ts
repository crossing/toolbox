// The wire half of Google's MCP servers. What matters: the headers their
// servers insist on, that a reply is never read as success when it is not,
// that a call is replayed only when Google cannot have run it, and that no
// token or raw body reaches an error message.

import { describe, expect, it, vi } from "vitest";
import { GoogleApprovalRequiredError, GoogleMcpClient, GoogleMcpError, parseReply } from "../src/googlemcp";
import { asError } from "../src/toolutil";

interface Sent {
  url: string;
  headers: Record<string, string>;
  body: { id: string; method: string; params: { name: string; arguments: unknown; _meta: Record<string, unknown> } };
}

type Answer = (sent: Sent, n: number) => Response | Promise<Response>;

const ok = (sent: Sent, result: unknown, init?: ResponseInit) =>
  Response.json({ jsonrpc: "2.0", id: sent.body.id, result }, init);
const fail = (sent: Sent, error: unknown, status = 200) =>
  Response.json({ jsonrpc: "2.0", id: sent.body.id, error }, { status });

function client(answer: Answer) {
  const sent: Sent[] = [];
  const refused: string[] = [];
  const mcp = new GoogleMcpClient(
    {
      token: async () => "fake-token-1",
      invalidate: async (failed) => {
        refused.push(failed);
        return "fake-token-2";
      },
    },
    async (url, init) => {
      const call = { url, headers: init!.headers as Record<string, string>, body: JSON.parse(String(init!.body)) } as Sent;
      sent.push(call);
      return answer(call, sent.length);
    },
  );
  return { mcp, sent, refused };
}

const failure = async (promise: Promise<unknown>): Promise<Error> =>
  promise.then(
    () => {
      throw new Error("expected a failure");
    },
    (err: Error) => err,
  );

describe("the request", () => {
  it("carries the headers Google's servers require and names the tool in both places", async () => {
    const { mcp, sent } = client((s) => ok(s, { structuredContent: { events: [] } }));
    expect(await mcp.callTool("calendar", "list_events", { pageSize: 5 })).toEqual({ events: [] });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe("https://calendarmcp.googleapis.com/mcp/v1");
    expect(sent[0]!.headers).toMatchObject({
      authorization: "Bearer fake-token-1",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": "list_events",
    });
    expect(sent[0]!.body.method).toBe("tools/call");
    expect(sent[0]!.body.params).toMatchObject({ name: "list_events", arguments: { pageSize: 5 } });
  });

  it("waits longer when a file travels with the call", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const { mcp } = client((s) => ok(s, { structuredContent: {} }));
    await mcp.callTool("gmail", "update_draft", { draftId: "FAKE-d1", body: "short" });
    await mcp.callTool("gmail", "update_draft", { draftId: "FAKE-d1", attachments: [{ content: "A".repeat(600_000) }] });
    await mcp.callTool("drive", "download_file_content", { fileId: "FAKE-1" });
    expect(timeout.mock.calls.flat()).toEqual([30_000, 150_000, 150_000]);
    timeout.mockRestore();
  });

  it("does not claim it can show an approval prompt", async () => {
    const { mcp, sent } = client((s) => ok(s, { structuredContent: {} }));
    await mcp.callTool("calendar", "list_events", {});
    expect(sent[0]!.body.params._meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({});
  });
});

describe("the reply", () => {
  it("falls back from structured content to JSON text to plain text", async () => {
    const text = (value: string) => client((s) => ok(s, { content: [{ type: "text", text: value }] })).mcp.callTool("calendar", "x", {});
    expect(await text('{"id":"e1"}')).toEqual({ id: "e1" });
    expect(await text("Event deleted.")).toEqual({ text: "Event deleted." });
  });

  it("reads an event stream, skipping notifications and other ids", async () => {
    const { mcp } = client((s) => {
      const event = (message: unknown) => `event: message\r\ndata: ${JSON.stringify(message)}\r\n\r\n`;
      return new Response(
        event({ jsonrpc: "2.0", method: "notifications/progress", params: {} }) +
          event({ jsonrpc: "2.0", id: "someone-else", result: { structuredContent: { wrong: true } } }) +
          event({ jsonrpc: "2.0", id: s.body.id, result: { structuredContent: { right: true } } }),
        { headers: { "content-type": "text/event-stream; charset=utf-8" } },
      );
    });
    expect(await mcp.callTool("calendar", "x", {})).toEqual({ right: true });
  });

  it("joins an event's data lines and accepts an error with no id, but not a result with no id", () => {
    expect(parseReply('data: {"id":"a",\ndata: "result":{}}\n\n', "text/event-stream", "a")).toEqual({ id: "a", result: {} });
    expect(parseReply('{"id":null,"error":{"code":-32700}}', "application/json", "a")).not.toBeNull();
    expect(parseReply('{"id":null,"result":{}}', "application/json", "a")).toBeNull();
  });

  it.each([
    ["an unreadable body", () => new Response("<html>secret page</html>")],
    ["another call's reply", () => Response.json({ jsonrpc: "2.0", id: "other", result: { structuredContent: {} } })],
  ])("treats %s as an unknown outcome, not a success", async (_name, answer) => {
    const err = await failure(client(answer).mcp.callTool("calendar", "create_event", {}));
    expect(err).toBeInstanceOf(GoogleMcpError);
    expect(err.message).toContain("check whether it was made");
    expect(err.message).not.toContain("secret page");
  });

  it("reports a tool error in Google's words", async () => {
    const { mcp } = client((s) => ok(s, { isError: true, content: [{ type: "text", text: "Event not found." }] }));
    expect((await failure(mcp.callTool("calendar", "x", {}))).message).toBe("Google Calendar: Event not found.");
  });

  it("reads the JSON-RPC error out of a non-2xx reply", async () => {
    const { mcp } = client((s) => fail(s, { code: -32020, message: "Header mismatch" }, 400));
    expect((await failure(mcp.callTool("calendar", "x", {}))).message).toBe("Google Calendar refused the call: Header mismatch");
  });
});

describe("a tool result under a non-2xx status", () => {
  it("is a failure, in Google's words", async () => {
    const { mcp } = client((s) => ok(s, { content: [{ type: "text", text: "startTime is malformed" }] }, { status: 400 }));
    expect((await failure(mcp.callTool("calendar", "x", {}))).message).toBe("Google Calendar request failed (status 400): startTime is malformed");
  });
});

describe("approvals", () => {
  it.each<[string, Answer]>([
    ["a missing-capability refusal", (s) => fail(s, { code: -32021, message: "needs confirmation" }, 400)],
    ["an unexpected prompt", (s) => ok(s, { resultType: "input_required", requestState: "opaque-state", inputRequests: {} })],
  ])("turns %s into a refusal that says nothing changed, and never answers it", async (_name, answer) => {
    const { mcp, sent } = client(answer);
    const err = await failure(mcp.callTool("calendar", "delete_event", { eventId: "e1" }));
    expect(err).toBeInstanceOf(GoogleApprovalRequiredError);
    expect(err.message).toContain("Nothing was changed");
    expect(err.message).not.toContain("opaque-state");
    expect(sent).toHaveLength(1);
    // And the tool layer shows it rather than "unexpected error".
    expect(asError(err).content[0]!.text).toBe(err.message);
  });
});

describe("failures", () => {
  it("replays once with a fresh token after a 401", async () => {
    const { mcp, sent, refused } = client((s, n) => (n === 1 ? new Response("", { status: 401 }) : ok(s, { structuredContent: { n } })));
    expect(await mcp.callTool("calendar", "x", {})).toEqual({ n: 2 });
    expect(refused).toEqual(["fake-token-1"]);
    expect(sent[1]!.headers.authorization).toBe("Bearer fake-token-2");
  });

  it("gives up after a second 401 and asks for a relink", async () => {
    const { mcp, sent } = client(() => new Response("", { status: 401 }));
    const err = await failure(mcp.callTool("calendar", "x", {}));
    expect(sent).toHaveLength(2);
    expect(err.message).toContain("Re-link");
    expect(err.message).not.toContain("fake-token");
  });

  it.each([403, 429, 500, 503])("does not replay a %i or echo its body", async (status) => {
    const { mcp, sent } = client(() => new Response("raw upstream detail", { status }));
    const err = await failure(mcp.callTool("calendar", "create_event", {}));
    expect(sent).toHaveLength(1);
    expect(err).toBeInstanceOf(GoogleMcpError);
    expect(err.message).not.toContain("raw upstream detail");
  });

  it("does not replay a lost connection, and warns that a change may have landed", async () => {
    const { mcp, sent } = client(() => {
      throw new TypeError("connection to 192.0.2.1 lost");
    });
    const err = await failure(mcp.callTool("calendar", "create_event", {}));
    expect(sent).toHaveLength(1);
    expect(err.message).toContain("check whether it was made");
    expect(err.message).not.toContain("192.0.2.1");
  });
});
