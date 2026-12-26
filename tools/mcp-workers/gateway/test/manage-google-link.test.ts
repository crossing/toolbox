// Linking and unlinking a Google account through each of the two OAuth
// clients, driven through the real /manage handlers over a real VaultStore.
// A grant only works with the client that issued it, so what matters is that
// the two never mix: not in the redirect, the exchange, the vault or a refresh.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signToken } from "../src/crypto";
import type { Env } from "../src/env";
import { GOOGLE_MCP_READ_SCOPES, GOOGLE_MCP_WRITE_SCOPES, GOOGLE_READ_SCOPES, GOOGLE_TOKEN_URL, scopesAllowWrite } from "../src/google";
import { routeKey } from "../src/googleroute";
import { handleLinkCallback, handleManage } from "../src/manage";
import { TokenBroker } from "../src/tokencache";
import { VaultStore } from "../src/vaultstore";
import { makeFakeSql } from "./sqlfake";

const OWNER = "owner@example.test";
const ORIGIN = "https://gw.example.test";

let store: VaultStore;
let env: Env;
let cookie: string;
let requests: { url: string; form: URLSearchParams }[];
let grantedScope: string;
let accountEmail: string;

beforeEach(async () => {
  store = new VaultStore(makeFakeSql());
  requests = [];
  grantedScope = GOOGLE_MCP_WRITE_SCOPES.join(" ");
  accountEmail = OWNER;
  env = {
    GWS_CLIENT_ID: "rest-id",
    GWS_CLIENT_SECRET: "rest-secret",
    GOOGLE_MCP_CLIENT_ID: "mcp-id",
    GOOGLE_MCP_CLIENT_SECRET: "mcp-secret",
    ALLOWED_EMAILS: OWNER,
    COOKIE_SECRET: "fake-cookie-secret",
    VAULT_KEY: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))),
    USER_VAULT: { idFromName: (name: string) => name, get: () => store },
  } as unknown as Env;
  cookie = `gateway_session=${await signToken(env.COOKIE_SECRET, { kind: "session", email: OWNER, exp: Date.now() + 60_000 })}`;
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, form: new URLSearchParams(String(init?.body ?? "")) });
    if (url === GOOGLE_TOKEN_URL) {
      return Response.json({ access_token: "fake-at", refresh_token: "fake-rt", expires_in: 3600, scope: grantedScope });
    }
    if (url.includes("userinfo")) return Response.json({ email: accountEmail });
    if (url.endsWith("/revoke")) return new Response("");
    throw new Error(`unexpected request to ${url}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

const post = (path: string, form: Record<string, string>) =>
  handleManage(
    new Request(`${ORIGIN}${path}`, { method: "POST", headers: { cookie }, body: new URLSearchParams(form) }),
    env,
    new URL(`${ORIGIN}${path}`),
  );

const managePage = async () => (await handleManage(new Request(`${ORIGIN}/manage`, { headers: { cookie } }), env, new URL(`${ORIGIN}/manage`))).text();

/** Follows a started link to the callback, as the browser would. */
async function finish(start: Response) {
  const redirect = new URL(start.headers.get("location")!);
  const nonce = start.headers.get("set-cookie")!.split(";")[0]!;
  const callback = new URL(`${ORIGIN}/callback?code=fake-code`);
  const state = redirect.searchParams.get("state")!.slice(2);
  const response = await handleLinkCallback(
    new Request(callback, { headers: { cookie: `${cookie}; ${nonce}` } }),
    env,
    callback,
    state,
  );
  return { redirect, response };
}

describe("linking", () => {
  it("runs the whole MCP link through the MCP client and files it under google-mcp", async () => {
    const { redirect, response } = await finish(await post("/manage/link", { client: "mcp", write: "1" }));
    expect(redirect.searchParams.get("client_id")).toBe("mcp-id");
    expect(redirect.searchParams.get("scope")).toBe(GOOGLE_MCP_WRITE_SCOPES.join(" "));
    expect(response.status).toBe(302);
    const exchange = requests.find((r) => r.url === GOOGLE_TOKEN_URL)!;
    expect(exchange.form.get("client_id")).toBe("mcp-id");
    expect(exchange.form.get("client_secret")).toBe("mcp-secret");
    expect(store.listAccounts().map((a) => [a.service, a.label])).toEqual([["google-mcp", OWNER]]);
  });

  it("asks for read scopes only without the write box", async () => {
    const start = await post("/manage/link", { client: "mcp" });
    expect(new URL(start.headers.get("location")!).searchParams.get("scope")).toBe(GOOGLE_MCP_READ_SCOPES.join(" "));
  });

  it("leaves the existing link as it was, and beside the new one", async () => {
    grantedScope = GOOGLE_READ_SCOPES.join(" ");
    const { redirect } = await finish(await post("/manage/link", {}));
    expect(redirect.searchParams.get("client_id")).toBe("rest-id");
    expect(requests.find((r) => r.url === GOOGLE_TOKEN_URL)!.form.get("client_secret")).toBe("rest-secret");
    const before = store.getAccount("google")!.ciphertext;
    grantedScope = GOOGLE_MCP_WRITE_SCOPES.join(" ");
    await finish(await post("/manage/link", { client: "mcp", write: "1" }));
    expect(store.listAccounts().map((a) => a.service)).toEqual(["google", "google-mcp"]);
    expect(store.getAccount("google")!.ciphertext).toBe(before);
  });

  it("refuses an account off the allowlist and revokes what it was given", async () => {
    accountEmail = "stranger@example.test";
    const { response } = await finish(await post("/manage/link", { client: "mcp" }));
    expect(response.status).toBe(403);
    expect(store.listAccounts()).toEqual([]);
    expect(requests.at(-1)!.url).toContain("/revoke");
  });

  it("offers nothing while the client is not configured", async () => {
    expect(await managePage()).toContain("Link for Google's MCP servers");
    env.GOOGLE_MCP_CLIENT_SECRET = undefined;
    expect(await managePage()).not.toContain("Link for Google's MCP servers");
    expect((await post("/manage/link", { client: "mcp" })).status).toBe(503);
  });

  it("needs a signed-in session", async () => {
    cookie = "";
    expect((await post("/manage/link", { client: "mcp" })).status).toBe(401);
  });
});

describe("a linked MCP account", () => {
  it("refreshes with the MCP client, and says so when that client is gone", async () => {
    await finish(await post("/manage/link", { client: "mcp", write: "1" }));
    requests = [];
    const later = () => Date.now() + 2 * 3_600_000;
    const broker = new TokenBroker(store, env, (url, init) => fetch(url, init), later);
    expect(await broker.accessToken("google-mcp", OWNER)).toMatchObject({ ok: true });
    expect(requests[0]!.form.get("client_id")).toBe("mcp-id");
    expect(requests[0]!.form.get("refresh_token")).toBe("fake-rt");

    const unset = new TokenBroker(store, { ...env, GOOGLE_MCP_CLIENT_ID: undefined }, (url, init) => fetch(url, init), () => later() * 2);
    const result = await unset.accessToken("google-mcp", OWNER);
    expect(result).toMatchObject({ ok: false, kind: "upstream" });
    expect((result as { message: string }).message).toContain("not configured");
    expect(requests).toHaveLength(1);
  });

  it("shows its access level and revokes its grant on unlink", async () => {
    await finish(await post("/manage/link", { client: "mcp", write: "1" }));
    expect(await managePage()).toContain("read + write");
    requests = [];
    await post("/manage/accounts", { action: "unlink", service: "google-mcp", label: OWNER });
    expect(requests.map((r) => [r.url, r.form.get("token")])).toEqual([["https://oauth2.googleapis.com/revoke", "fake-rt"]]);
    expect(store.listAccounts()).toEqual([]);
  });

  it("counts calendar.events, and nothing read-only, as write access", () => {
    expect(scopesAllowWrite(GOOGLE_MCP_READ_SCOPES)).toBe(false);
    expect(scopesAllowWrite(GOOGLE_MCP_WRITE_SCOPES)).toBe(true);
  });
});

describe("switching Drive between REST and Google's MCP server", () => {
  const route = (via: string, over: Record<string, string> = {}) => post("/manage/google-route", { service: "drive", label: OWNER, via, ...over });
  const setting = () => store.getSetting(routeKey("drive", OWNER));

  it("offers the switch only once the account is linked both ways, and switches back", async () => {
    store.putAccount("google", OWNER, "sealed", GOOGLE_READ_SCOPES);
    expect(await managePage()).not.toContain("/manage/google-route");
    store.putAccount("google-mcp", OWNER, "sealed", GOOGLE_MCP_READ_SCOPES);
    expect(await managePage()).toContain("Use Google&#39;s MCP server");
    expect((await route("mcp")).status).toBe(303);
    expect(setting()).toBe("mcp");
    expect(await managePage()).toContain("Go back to REST");
    await route("rest");
    expect(setting()).toBeNull();
  });

  it("refuses to switch to a link that is missing, or that was made before Drive was asked for", async () => {
    store.putAccount("google", OWNER, "sealed", GOOGLE_READ_SCOPES);
    expect((await route("mcp")).status).toBe(400);
    store.putAccount("google-mcp", OWNER, "sealed", ["https://www.googleapis.com/auth/calendar.events"]);
    expect((await route("mcp")).status).toBe(400);
    expect(await managePage()).toContain("re-link it for MCP");
    expect(setting()).toBeNull();
  });

  it("refuses a service that has only one way, and anyone not signed in", async () => {
    store.putAccount("google-mcp", OWNER, "sealed", GOOGLE_MCP_READ_SCOPES);
    expect((await route("mcp", { service: "freeagent" })).status).toBe(400);
    expect((await route("mcp", { service: "constructor" })).status).toBe(400);
    cookie = "";
    expect((await route("mcp")).status).toBe(401);
    expect(setting()).toBeNull();
  });
});
