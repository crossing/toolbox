// Approving in the chat, through the SDK's own server so that the wire format,
// the signed state and the capability checks are the real ones.

import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { beforeEach, describe, expect, it } from "vitest";
import { Approvals } from "../src/approvals";
import { registerCalendarReadTools, registerCalendarWriteTools } from "../src/calendar";
import { approvalStateCodec, askingServer } from "../src/chatapproval";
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

const answer = (state: string, choice: string) => ({ requestState: state, inputResponses: { approval_choice: { action: "accept", content: { approval_choice: choice } } } });
const rows = () => store.listApprovals(10);

describe("a client that can show the question", () => {
  it("gets Google's question, without the tool-wide choice, and nothing has run", async () => {
    const { result } = await call("calendar_delete_event", DELETE);
    expect(result.resultType).toBe("input_required");
    const { params, method } = result.inputRequests.approval_choice;
    expect(method).toBe("elicitation/create");
    expect(params.mode).toBe("form");
    expect(params.message).toBe(`Google Calendar · delete_event, as ${OWNER}\n\nDentist (https://calendar.google.com/e?x=1)\nWed, 10:00`);
    expect(params.requestedSchema.required).toEqual(["approval_choice"]);
    expect(params.requestedSchema.properties.approval_choice).toMatchObject({
      title: "Allow it?",
      enum: ["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "DENY_ONCE"],
      enumNames: ["label ALLOW_ONCE", "label ALLOW_AUDIENCE_ALWAYS", "label DENY_ONCE"],
    });
    expect(sent).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
  });

  it("runs the kept call once on Allow, whatever arguments come back, and logs it", async () => {
    const { result } = await call("calendar_delete_event", DELETE);
    const yes = answer(result.requestState, "ALLOW_ONCE");
    const { body } = await call("calendar_delete_event", { ...DELETE, event_id: "another" }, yes);
    expect(body).toMatchObject({ status: "done", result: { deleted: true } });
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({ requestState: "google-state", arguments: { eventId: "e1" } });
    expect(audits.at(-1)).toMatch(/^approval: delete_event \| ALLOW_ONCE for request .*, answered in the chat \| ok$/);

    const { body: replay } = await call("calendar_delete_event", DELETE, yes);
    expect(replay.status).toBe("done");
    expect(sent).toHaveLength(2);
  });

  it("changes nothing on Don't allow", async () => {
    const { result } = await call("calendar_delete_event", DELETE);
    const { body } = await call("calendar_delete_event", DELETE, answer(result.requestState, "DENY_ONCE"));
    expect(body.status).toBe("refused");
    expect(audits.at(-1)).toMatch(/refused$/);
  });

  it.each(["decline", "cancel"])("leaves it for the page when the client answers %s", async (action) => {
    const { result } = await call("calendar_delete_event", DELETE);
    const { body } = await call("calendar_delete_event", DELETE, { requestState: result.requestState, inputResponses: { approval_choice: { action } } });
    expect(body).toMatchObject({ status: "waiting", url: PAGE });
    expect(sent).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
  });

  it("asks again when Google does", async () => {
    google = () => held(["ALLOW_ONCE", "DENY_ONCE"]);
    const first = await call("calendar_delete_event", DELETE);
    const second = await call("calendar_delete_event", DELETE, answer(first.result.requestState, "ALLOW_ONCE"));
    expect(second.result.resultType).toBe("input_required");
    expect(rows()).toHaveLength(1);
  });
});

describe("what an answer in the chat cannot do", () => {
  it.each(["ALLOW_TOOL_ALWAYS", "ALLOW_EVERYTHING"])("choose %s", async (choice) => {
    const { result } = await call("calendar_delete_event", DELETE);
    await call("calendar_delete_event", DELETE, answer(result.requestState, choice));
    expect(sent).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
  });

  it("decide with only an approval id, or for another owner, client or tool", async () => {
    const { result } = await call("calendar_delete_event", DELETE);
    const state = result.requestState as string;
    const id = rows()[0]!.id;
    const attempts: [string, string, Client?][] = [
      ["calendar_delete_event", id],
      ["calendar_delete_event", `${state.slice(0, -4)}AAAA`],
      ["calendar_delete_event", state, { email: "else@example.test" }],
      ["calendar_delete_event", state, { clientId: "c2" }],
      ["calendar_list_calendars", state],
    ];
    for (const [tool, stolen, client] of attempts) {
      const { reply } = await call(tool, tool === "calendar_delete_event" ? DELETE : {}, answer(stolen, "ALLOW_ONCE"), client);
      expect(reply.error ?? reply.result.isError).toBeTruthy();
    }
    expect(sent).toHaveLength(1);
    expect(rows()[0]).toMatchObject({ status: "waiting" });
  });
});

describe("when the question cannot be shown", () => {
  it("points to the page if the client has no forms", async () => {
    for (const capabilities of [{}, { elicitation: { url: {} } }]) {
      const { body } = await call("calendar_delete_event", DELETE, {}, { capabilities });
      expect(body).toMatchObject({ status: "waiting_for_approval", url: PAGE });
    }
  });

  it("points to the page rather than cut the question short", async () => {
    google = () => held(ALL, "x".repeat(5000));
    const { body } = await call("calendar_delete_event", DELETE);
    expect(body).toMatchObject({ status: "waiting_for_approval", url: PAGE });
  });
});
