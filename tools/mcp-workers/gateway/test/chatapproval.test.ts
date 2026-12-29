// Approving in the chat, through the SDK's own server so that the wire format,
// the signed state and the capability checks are the real ones.

import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Approvals } from "../src/approvals";
import { registerCalendarReadTools, registerCalendarWriteTools } from "../src/calendar";
import { approvalStateCodec, askingServer } from "../src/chatapproval";
import { asResult, WAITING_META } from "../src/toolutil";
import { GoogleMcpClient } from "../src/googlemcp";
import { auditedServer, type GatewayToolContext } from "../src/registry";
import { VaultStore } from "../src/vaultstore";
import { makeFakeSql } from "./sqlfake";

const OWNER = "owner@example.test";
const PAGE = "https://gw.example.test/manage/approvals";
const VAULT_KEY = btoa("0".repeat(32));
const ALL = ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"];
const DELETE = { event_id: "e1", confirm: true, caller: "claude-code test" };

type Json = Record<string, any>;
let store: VaultStore;
let google: (params: Json) => unknown;
let sent: Json[];
let audits: string[];

const held = (options = ALL, message = "**[Dentist](https://calendar.google.com/e?x=1)**\nWed, 10:00") => ({
  resultType: "input_required",
  requestState: "google-state",
  inputRequests: {
    approval_choice: {
      method: "elicitation/create",
      params: {
        mode: "form",
        message,
        requestedSchema: {
          type: "object",
          properties: { approval_choice: { type: "string", title: "Allow it?", enum: options, enumNames: options.map((o) => `label ${o}`) } },
        },
      },
    },
  },
});

const fetcher = async (_input: unknown, init?: RequestInit) => {
  const { id, params } = JSON.parse(String(init!.body)) as { id: string; params: Json };
  sent.push(params);
  return Response.json({ jsonrpc: "2.0", id, result: google(params) });
};

beforeEach(() => {
  store = new VaultStore(makeFakeSql());
  sent = [];
  audits = [];
  google = (p) => {
    if (!p.inputResponses) return held();
    const choice = p.inputResponses.approval_choice.content.approval_choice as string;
    return choice.startsWith("DENY") ? { isError: true, content: [{ type: "text", text: "UserDeniedAction" }] } : { structuredContent: { deleted: true } };
  };
});

interface Client {
  capabilities?: Json;
  email?: string;
  clientId?: string;
}

/** One request to a gateway built for it, as index.ts does. */
async function call(name: string, args: Json, extra: Json = {}, { capabilities = { elicitation: { form: {}, url: {} } }, email = OWNER, clientId = "c1" }: Client = {}) {
  const approvals = new Approvals(store, VAULT_KEY);
  const audit = async (tool: string, summary: string, status: string) => void audits.push(`${tool} | ${summary} | ${status}`);
  const google_ = (hold?: ConstructorParameters<typeof GoogleMcpClient>[2]) => new GoogleMcpClient({ token: async () => "fake-at" }, fetcher as never, hold);
  const build = () => {
    const server = new McpServer({ name: "t", version: "1" }, { requestState: { verify: approvalStateCodec("fake-secret", email).verify } });
    const asking = askingServer(server, { approvals, url: PAGE, email, secret: "fake-secret", client: async () => google_(), audit });
    const client = async () => google_(async (c) => ({ id: await approvals.hold("calendar", OWNER, c), url: PAGE }));
    registerCalendarReadTools(asking, client);
    registerCalendarWriteTools(auditedServer(asking, { audit } as unknown as GatewayToolContext), client);
    return server;
  };
  const request = new Request("https://gw.example.test/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2026-07-28",
      "mcp-method": "tools/call",
      "mcp-name": name,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        ...extra,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "test", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": capabilities,
        },
      },
    }),
  });
  const response = await createMcpHandler(build).fetch(request, { authInfo: { token: "t", clientId, scopes: [] } });
  const text = await response.text();
  const line = text.split("\n").filter((l) => l.startsWith("data:")).at(-1);
  const reply = JSON.parse(line ? line.slice(5) : text) as Json;
  let body: Json = {};
  try {
    body = JSON.parse(reply.result.content[0].text) as Json;
  } catch {
    // not a finished JSON result
  }
  return { reply, result: reply.result as Json, body };
}

const reply_ = (state: string, action: string, content?: Json) => ({ requestState: state, inputResponses: { approval: { action, ...(content && { content }) } } });
const accept = (state: string, content: Json = {}) => reply_(state, "accept", content);
const rows = () => store.listApprovals(10);
const ask = async () => (await call("calendar_delete_event", DELETE)).result;
/** Lets a person's reading time pass. */
const read = () => vi.setSystemTime(Date.now() + 5000);

beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

describe("a client that can show the question", () => {
  it("gets one yes-or-no question, and nothing has run", async () => {
    google = () => held(["ALLOW_ONCE", "DENY_ONCE"]);
    const result = await ask();
    expect(result.resultType).toBe("input_required");
    const { params, method } = result.inputRequests.approval;
    expect(method).toBe("elicitation/create");
    expect(params.mode).toBe("form");
    expect(params.message).toBe(
      `Google Calendar · delete_event, as ${OWNER}\n\nDentist (https://calendar.google.com/e?x=1)\nWed, 10:00\n\nAllow it?`,
    );
    expect(params.requestedSchema).toEqual({ type: "object", properties: {} });
    expect(sent).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
  });

  it("gets an optional tick box for one recipient or file, never for the whole tool", async () => {
    const { requestedSchema } = (await ask()).inputRequests.approval.params;
    expect(requestedSchema.properties).toEqual({ always: { type: "boolean", title: "label ALLOW_AUDIENCE_ALWAYS", default: false } });
    expect(requestedSchema.required).toBeUndefined();
  });

  it("runs the kept call once on Accept, whatever arguments come back, and logs it", async () => {
    const yes = accept((await ask()).requestState);
    const { body } = await call("calendar_delete_event", { ...DELETE, event_id: "another" }, yes);
    expect(body).toMatchObject({ status: "done", result: { deleted: true } });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      requestState: "google-state",
      arguments: { eventId: "e1" },
      inputResponses: { approval_choice: { content: { approval_choice: "ALLOW_ONCE" } } },
    });
    expect(audits.at(-1)).toMatch(/^approval: delete_event \| ALLOW_ONCE for request .*, answered in the chat \| ok$/);

    const { body: replay } = await call("calendar_delete_event", DELETE, yes);
    expect(replay.status).toBe("done");
    expect(sent).toHaveLength(2);
  });

  it.each([
    [{ always: true }, "ALLOW_AUDIENCE_ALWAYS"],
    [{ always: false }, "ALLOW_ONCE"],
    [{ always: "true" }, "ALLOW_ONCE"],
  ])("takes the tick box %j as %s", async (content, choice) => {
    await call("calendar_delete_event", DELETE, accept((await ask()).requestState, content));
    expect(sent[1]!.inputResponses.approval_choice.content.approval_choice).toBe(choice);
  });

  it("refuses on Decline, and nothing has changed", async () => {
    const { requestState } = await ask();
    read();
    const { body } = await call("calendar_delete_event", DELETE, reply_(requestState, "decline"));
    expect(body.status).toBe("refused");
    expect(sent[1]!.inputResponses.approval_choice.content.approval_choice).toBe("DENY_ONCE");
    expect(audits.at(-1)).toMatch(/refused$/);
  });

  it("leaves it for the page when nobody can have read it, or it was cancelled", async () => {
    const { requestState } = await ask();
    const instant = await call("calendar_delete_event", DELETE, reply_(requestState, "decline"));
    expect(instant.body).toMatchObject({ status: "waiting", url: PAGE });
    read();
    for (const answer of [reply_(requestState, "cancel"), { requestState }]) {
      expect((await call("calendar_delete_event", DELETE, answer)).body).toMatchObject({ status: "waiting", url: PAGE });
    }
    expect(sent).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
  });

  it("still takes an answer after an hour", async () => {
    const { requestState } = await ask();
    vi.setSystemTime(Date.now() + 60 * 60 * 1000);
    expect((await call("calendar_delete_event", DELETE, accept(requestState))).body.status).toBe("done");
  });

  it("asks again when Google does", async () => {
    google = () => held(["ALLOW_ONCE", "DENY_ONCE"]);
    const second = await call("calendar_delete_event", DELETE, accept((await ask()).requestState));
    expect(second.result.resultType).toBe("input_required");
    expect(rows()).toHaveLength(1);
  });
});

describe("what an answer in the chat cannot do", () => {
  it("allow the tool for good", async () => {
    google = () => held(["ALLOW_ONCE", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"]);
    const { requestState } = await ask();
    await call("calendar_delete_event", DELETE, accept(requestState, { always: true, approval_choice: "ALLOW_TOOL_ALWAYS" }));
    expect(sent[1]!.inputResponses.approval_choice.content.approval_choice).toBe("ALLOW_ONCE");
  });

  it("decide with only an approval id, after 7 days, or for another owner, client or tool", async () => {
    const state = (await ask()).requestState as string;
    const id = rows()[0]!.id;
    const attempts: [string, string, Client?][] = [
      ["calendar_delete_event", id],
      ["calendar_delete_event", `${state.slice(0, -4)}AAAA`],
      ["calendar_delete_event", state, { email: "else@example.test" }],
      ["calendar_delete_event", state, { clientId: "c2" }],
      ["calendar_list_calendars", state],
    ];
    const refusedAll = async () => {
      for (const [tool, stolen, client] of attempts) {
        const { reply } = await call(tool, tool === "calendar_delete_event" ? DELETE : {}, accept(stolen), client);
        expect(reply.error ?? reply.result.isError).toBeTruthy();
      }
    };
    await refusedAll();
    vi.setSystemTime(Date.now() + 7 * 24 * 60 * 60 * 1000 + 1000);
    attempts.push(["calendar_delete_event", state]);
    await refusedAll();
    expect(sent).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
  });
});

describe("forwarding a long mail", () => {
  const OWN = "copies@gw.example.test";
  const MAIL = `To: ${OWN}\n\nSubject: Fwd: Big\\_one\n\nBody:\n${"x".repeat(6000)}END`;

  /** What the owner is asked about a held forward with these arguments; null if only the page has it. */
  async function asked(args: Json, tool = "forward"): Promise<string | null> {
    const approvals = new Approvals(store, VAULT_KEY);
    const id = await approvals.hold("calendar", OWNER, {
      server: "calendar",
      tool,
      args,
      prompt: { message: MAIL, title: "Allow it?", requestKey: "k", field: "f", options: ALL.map((value) => ({ value, label: value })) },
    });
    let wrapped: (args: unknown, ctx: unknown) => Promise<Json> = async () => ({});
    const server = { registerTool: (_name: string, _config: unknown, handler: typeof wrapped) => void (wrapped = handler) };
    askingServer(server as never, { approvals, url: PAGE, email: OWNER, secret: "fake-secret", client: async () => null as never, ownAddress: OWN, audit: async () => {} })
      .registerTool("t", {} as never, (async () => ({ ...asResult({}), _meta: { [WAITING_META]: id } })) as never);
    const envelope = { "io.modelcontextprotocol/clientCapabilities": { elicitation: { form: {} } } };
    const result = await wrapped({}, { mcpReq: { envelope } });
    return result.inputRequests?.approval.params.message ?? null;
  }

  it("to the gateway itself is asked in the chat, saying what is left out", async () => {
    const text = (await asked({ to: [OWN], messageId: "m" }))!;
    expect(text).toContain(`To: ${OWN}`);
    expect(text).toContain("Fwd: Big_one");
    expect(text).toContain(`The rest of the quoted mail is on ${PAGE}`);
    expect(text).not.toContain("END");
    expect(text.length).toBeLessThan(1500);
  });

  it("to anyone else, also, is never shortened", async () => {
    for (const args of [{ to: ["eve@evil.test"] }, { to: [OWN, "eve@evil.test"] }, { to: [OWN], bcc: ["eve@evil.test"] }, { to: OWN }]) {
      expect(await asked(args)).toBeNull();
    }
    expect(await asked({ to: [OWN] }, "send_message")).toBeNull();
  });
});

describe("when the question cannot be shown", () => {
  it("points to the page if the client has no forms", async () => {
    for (const capabilities of [{}, { elicitation: { url: {} } }]) {
      const { body } = await call("calendar_delete_event", DELETE, {}, { capabilities });
      expect(body).toMatchObject({ status: "waiting_for_approval", url: PAGE });
    }
  });

  it("points to the page if the text is too long or the choices are not yes or no", async () => {
    for (const prompt of [held(ALL, "x".repeat(5000)), held(["ALLOW_SESSION", "DENY_ONCE"]), held(["ALLOW_ONCE"])]) {
      google = () => prompt;
      const { body } = await call("calendar_delete_event", DELETE);
      expect(body).toMatchObject({ status: "waiting_for_approval", url: PAGE });
    }
  });
});
