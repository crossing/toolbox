// Approvals end to end over a real vault store: a tool call Google holds, the
// owner's decision through the real /manage handler, and what the agent can
// read back. What matters most: only that page can approve, a call runs at most
// once and exactly as it was shown, and no unknown outcome reads as done.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Approvals, registerApprovalTools } from "../src/approvals";
import { registerCalendarWriteTools } from "../src/calendar";
import { encryptJson, importVaultKey, signToken } from "../src/crypto";
import type { Env } from "../src/env";
import { ApprovalPendingError, GoogleMcpClient } from "../src/googlemcp";
import { handleManage } from "../src/manage";
import { auditedServer, registerGatewayTools, SERVICES, type GatewayToolContext } from "../src/registry";
import { VaultStore } from "../src/vaultstore";
import { makeFakeSql } from "./sqlfake";

const OWNER = "owner@example.test";
const ORIGIN = "https://gw.example.test";
const URL_ = `${ORIGIN}/manage/approvals`;
const DAY = 24 * 60 * 60 * 1000;
const VAULT_KEY = btoa("0".repeat(32));

const prompt = (options: string[], message = "Delete **Dentist**?") => ({
  resultType: "input_required",
  requestState: "opaque-state",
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
const ONCE = ["ALLOW_ONCE", "DENY_ONCE"];
const refusedByUser = { isError: true, content: [{ type: "text", text: "UserDeniedAction" }] };

interface Params {
  name: string;
  arguments: Record<string, unknown>;
  requestState?: string;
  inputResponses?: { approval_choice: { action: string; content: { approval_choice: string } } };
  _meta: Record<string, unknown>;
}

let store: VaultStore;
let env: Env;
let google: (params: Params) => unknown;
let sent: Params[];

const fetcher = async (input: string | URL | Request, init?: RequestInit) => {
  if (!String(input).startsWith("https://calendarmcp.googleapis.com/")) throw new Error(`unexpected request to ${String(input)}`);
  const body = JSON.parse(String(init!.body)) as { id: string; params: Params };
  sent.push(body.params);
  return Response.json({ jsonrpc: "2.0", id: body.id, result: await google(body.params) });
};

beforeEach(async () => {
  store = new VaultStore(makeFakeSql());
  store.setServiceEnabled("calendar", true);
  const link = { refreshToken: "fake-rt", accessToken: "fake-at", expiresAt: Date.now() + DAY, issuedAt: Date.now() };
  store.putAccount("google-mcp", OWNER, await encryptJson(await importVaultKey(VAULT_KEY), link), []);
  sent = [];
  google = (p) => (p.inputResponses ? { structuredContent: { deleted: true } } : prompt(ONCE));
  const stub = Object.assign(Object.create(store) as VaultStore, {
    accessToken: async () => ({ ok: true, accessToken: "fake-at", expiresAt: Date.now() + DAY }),
  });
  env = {
    ALLOWED_EMAILS: OWNER,
    COOKIE_SECRET: "fake-cookie-secret",
    VAULT_KEY,
    USER_VAULT: { idFromName: (name: string) => name, get: () => stub },
  } as unknown as Env;
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => vi.unstubAllGlobals());

type Handler = (args: Record<string, unknown>, extra?: unknown) => Promise<{ content: { text: string }[]; isError?: boolean }>;

/** An agent's session: the calendar write tools and gateway_approval_result. */
function agent(now: () => number = Date.now) {
  const approvals = new Approvals(store, VAULT_KEY, now);
  const audits: string[] = [];
  const tools = new Map<string, Handler>();
  const server = { registerTool: (name: string, _config: unknown, handler: Handler) => tools.set(name, handler) } as never;
  const ctx = { audit: async (tool: string, _s: string, status: string) => void audits.push(`${tool}: ${status}`) } as unknown as GatewayToolContext;
  registerCalendarWriteTools(auditedServer(server, ctx), async () =>
    new GoogleMcpClient({ token: async () => "fake-at" }, fetcher, async (call) => ({ id: await approvals.hold("calendar", OWNER, call), url: URL_ })),
  );
  registerApprovalTools(server, () => approvals, URL_);
  const call = async (name: string, args: Record<string, unknown>) => {
    const { content, isError } = await tools.get(name)!(args, {});
    let body: Record<string, unknown> = {};
    try {
      body = JSON.parse(content[0]!.text) as Record<string, unknown>;
    } catch {
      // an error message, not JSON
    }
    return { text: content[0]!.text, body, isError };
  };
  return { call, audits, approvals };
}

const ask = async (a = agent()) => {
  const { body } = await a.call("calendar_delete_event", { event_id: "e1", confirm: true });
  return { ...a, id: body.approval_id as string, body };
};
const outcome = async (id: string) => (await agent().call("gateway_approval_result", { approval_id: id })).body;

async function owner(form?: Record<string, string>, headers: Record<string, string> = { origin: ORIGIN }, email = OWNER) {
  const session = await signToken(env.COOKIE_SECRET, { kind: "session", email, exp: Date.now() + 60_000 });
  const request = new Request(URL_, {
    ...(form && { method: "POST", body: new URLSearchParams(form) }),
    headers: { cookie: `gateway_session=${session}`, ...headers },
  });
  const response = await handleManage(request, env, new URL(URL_));
  return { status: response.status, html: await response.text(), headers: response.headers };
}

describe("a call Google holds", () => {
  it("is kept, and the agent is told nothing has happened yet", async () => {
    const { body, audits } = await ask();
    expect(body).toMatchObject({ status: "waiting_for_approval", url: URL_ });
    expect(audits).toEqual(["calendar_delete_event: waiting"]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!._meta["io.modelcontextprotocol/clientCapabilities"]).toEqual({ elicitation: { form: {} } });
    expect(await outcome(body.approval_id as string)).toMatchObject({ status: "waiting", url: URL_ });
  });

  it("is stored encrypted", async () => {
    const { id } = await ask();
    const { ciphertext } = store.getApproval(id)!;
    for (const secret of ["delete_event", "Dentist", "opaque-state"]) expect(ciphertext).not.toContain(secret);
  });

  it("stops a tool made of several calls, because it throws", async () => {
    const mcp = new GoogleMcpClient({ token: async () => "t" }, fetcher, async () => ({ id: "x", url: URL_ }));
    await expect(mcp.callTool("calendar", "delete_event", {})).rejects.toBeInstanceOf(ApprovalPendingError);
  });

  it("is refused, not kept, when Google asks something other than one choice", async () => {
    google = () => ({ resultType: "input_required", requestState: "s", inputRequests: { a: { method: "sampling/createMessage", params: {} } } });
    const { text, isError } = await agent().call("calendar_delete_event", { event_id: "e1", confirm: true });
    expect(isError).toBe(true);
    expect(text).toContain("Nothing was changed");
    expect(store.listApprovals(10)).toEqual([]);
  });

  it("is refused when it is too large to keep", async () => {
    const { text, isError } = await agent().call("calendar_create_event", { title: "x".repeat(2_000_000), start: "a", end: "b" });
    expect(isError).toBe(true);
    expect(text).toContain("too large");
    expect(store.listApprovals(10)).toEqual([]);
  });
});

describe("the owner's decision", () => {
  it("runs the very same call once, and the agent can collect the result", async () => {
    const { id } = await ask();
    const { status, html } = await owner({ id, choice: "ALLOW_ONCE" });
    expect(status).toBe(200);
    expect(html).toContain("Approved, and done.");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      name: "delete_event",
      arguments: sent[0]!.arguments,
      requestState: "opaque-state",
      inputResponses: { approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } },
    });
    expect(await outcome(id)).toMatchObject({ status: "done", result: { deleted: true } });
    expect(store.listAudit(1)[0]).toMatchObject({ tool: "approval: delete_event", status: "ok" });
  });

  it("cannot be used twice, even at the same moment", async () => {
    const { id } = await ask();
    const pages = await Promise.all([owner({ id, choice: "ALLOW_ONCE" }), owner({ id, choice: "ALLOW_ONCE" })]);
    expect(pages.filter((p) => p.html.includes("Approved, and done."))).toHaveLength(1);
    await owner({ id, choice: "ALLOW_ONCE" });
    expect(sent.filter((p) => p.inputResponses)).toHaveLength(1);
  });

  it("can be a refusal, which tells Google and warns the agent off", async () => {
    google = (p) => (p.inputResponses ? refusedByUser : prompt(ONCE));
    const { id } = await ask();
    expect((await owner({ id, choice: "DENY_ONCE" })).html).toContain("Not allowed.");
    expect(sent[1]!.inputResponses!.approval_choice.content.approval_choice).toBe("DENY_ONCE");
    expect(await outcome(id)).toMatchObject({ status: "refused", note: expect.stringContaining("Do not retry") });
  });

  it("stays a refusal when Google cannot be reached", async () => {
    const { id } = await ask();
    google = () => {
      throw new Error("down");
    };
    await owner({ id, choice: "DENY_ONCE" });
    expect(await outcome(id)).toMatchObject({ status: "refused" });
  });

  it("must be one Google offered", async () => {
    const { id } = await ask();
    expect((await owner({ id, choice: "ALLOW_TOOL_ALWAYS" })).html).toContain("does not offer that choice");
    expect(sent).toHaveLength(1);
    expect(await outcome(id)).toMatchObject({ status: "waiting" });
  });

  it("comes too late after 7 days", async () => {
    const { id } = await ask(agent(() => Date.now() - 7 * DAY));
    const { html } = await owner({ id, choice: "ALLOW_ONCE" });
    expect(html).toContain("no longer waiting");
    expect(sent).toHaveLength(1);
    expect(await outcome(id)).toMatchObject({ status: "expired" });
  });

  it("is asked for again when Google does, with the new question", async () => {
    google = (p) => (p.requestState === "opaque-state" ? { ...prompt(ONCE, "It changed. Still?"), requestState: "second" } : p.inputResponses ? { structuredContent: { ok: 1 } } : prompt(ONCE));
    const { id } = await ask();
    const { html } = await owner({ id, choice: "ALLOW_ONCE" });
    expect(html).toContain("It changed. Still?");
    expect(await outcome(id)).toMatchObject({ status: "waiting" });
    await owner({ id, choice: "ALLOW_ONCE" });
    expect(sent.at(-1)!.requestState).toBe("second");
    expect(await outcome(id)).toMatchObject({ status: "done" });
  });

  it("does not claim success when the connection is lost, and does not try again", async () => {
    const { id } = await ask();
    google = () => {
      throw new Error("down");
    };
    await owner({ id, choice: "ALLOW_ONCE" });
    expect(await outcome(id)).toMatchObject({ status: "failed", note: expect.stringContaining("check whether it was made") });
    expect(sent).toHaveLength(2);
  });

  it("reads as unknown when the gateway died halfway", async () => {
    const { id } = await ask();
    store.claimApproval(id, Date.now() - 10 * 60 * 1000);
    expect(await outcome(id)).toMatchObject({ status: "failed", note: expect.stringContaining("interrupted") });
  });

  it("does not run with the service switched off", async () => {
    const { id } = await ask();
    store.setServiceEnabled("calendar", false);
    await owner({ id, choice: "ALLOW_ONCE" });
    expect(sent).toHaveLength(1);
    expect(await outcome(id)).toMatchObject({ status: "failed" });
  });

  it("is dropped with the account it would have run as", async () => {
    const { id } = await ask();
    store.deleteAccount("google-mcp", OWNER);
    expect(store.getApproval(id)).toBeNull();
  });
});

describe("who can decide", () => {
  it("is nobody without a sign-in, or from another origin", async () => {
    const { id } = await ask();
    const form = new URLSearchParams({ id, choice: "ALLOW_ONCE" });
    const anonymous = await handleManage(new Request(URL_, { method: "POST", body: form, headers: { origin: ORIGIN } }), env, new URL(URL_));
    expect(anonymous.status).toBe(401);
    for (const headers of [{}, { origin: "https://other.example.test" }, { origin: "null" }] as Record<string, string>[]) {
      expect((await owner({ id, choice: "ALLOW_ONCE" }, headers)).status).toBe(403);
    }
    expect(sent).toHaveLength(1);
    expect(await outcome(id)).toMatchObject({ status: "waiting" });
  });

  it("is never an agent: no tool takes a decision", async () => {
    const tools = new Map<string, { schema: { shape?: Record<string, unknown> }; readOnly?: boolean }>();
    const server = {
      registerTool: (name: string, config: { inputSchema: { shape?: Record<string, unknown> }; annotations?: { readOnlyHint?: boolean } }) =>
        tools.set(name, { schema: config.inputSchema, readOnly: config.annotations?.readOnlyHint }),
    } as never;
    const ctx = {} as GatewayToolContext;
    registerGatewayTools(server, ctx);
    for (const service of SERVICES) {
      service.registerRead(server, ctx);
      service.registerWrite?.(server, ctx);
    }
    expect([...tools].filter(([name, t]) => /approv/.test(name) && !/explanation/.test(name)).map(([name, t]) => [name, t.readOnly, Object.keys(t.schema.shape!)])).toEqual([
      ["gateway_approval_result", true, ["approval_id"]],
    ]);
  });
});

describe("the page", () => {
  it("shows Google's words and the exact arguments as plain text, and cannot be framed", async () => {
    google = () => prompt(ONCE, "<script>alert(1)</script> **bold**");
    const a = agent();
    await a.call("calendar_delete_event", { event_id: "<img src=x>", confirm: true });
    const { html, headers } = await owner();
    expect(html).not.toContain("<script>alert");
    expect(html).not.toContain("<img src=x>");
    expect(html).toContain("&lt;img src=x&gt;");
    expect(html).toContain("label ALLOW_ONCE");
    expect(headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  });

  it("puts the tool-wide choice behind a warning", async () => {
    google = () => prompt(["ALLOW_ONCE", "ALLOW_AUDIENCE_ALWAYS", "ALLOW_TOOL_ALWAYS", "DENY_ONCE"]);
    await ask();
    const { html } = await owner();
    expect(html.indexOf("Every agent on this gateway could then use")).toBeLessThan(html.indexOf('value="ALLOW_TOOL_ALWAYS"'));
    expect(html.match(/value="ALLOW_TOOL_ALWAYS"/g)).toHaveLength(1);
  });

  it("keeps its results for a week and then forgets them", async () => {
    const { id } = await ask(agent(() => Date.now() - 15 * DAY));
    expect(store.getApproval(id)).not.toBeNull();
    await ask();
    expect(store.getApproval(id)).toBeNull();
  });
});
