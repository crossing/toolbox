// The management interface: a tiny server-rendered app on /manage where the
// owner toggles services, links/unlinks Google accounts, and picks defaults.
// Authenticated by the same Google identity sign-in as the connector, with
// its own HMAC-signed session cookie — no dependency on any MCP grant.
//
// CSRF posture: session cookie is SameSite=Lax + HttpOnly + Secure, so
// cross-site form POSTs never carry it; the login and link flows each pin a
// nonce cookie against their signed OAuth state (Lax cookies do ride along
// on Google's top-level redirect back to /callback).

import { escapeHtml } from "@toolbox/mcp-shared";
import { page, pill } from "./html";
import { handleApprovalsManage } from "./manage-approvals";
import { handleSmsManage } from "./manage-sms";
import { handleWhatsappManage } from "./manage-whatsapp";
import { encryptJson, decryptJson, importVaultKey, randomToken, signToken, verifyToken } from "./crypto";
import { vaultFor, type Env } from "./env";
import { stagingFor } from "./files/http";
import { accountOrigin } from "./files/staging";
import {
  buildIdentityRedirect,
  buildLinkRedirect,
  emailAllowed,
  exchangeIdentityCode,
  exchangeLinkCode,
  fetchUserEmail,
  GOOGLE_MCP_READ_SCOPES,
  GOOGLE_MCP_WRITE_SCOPES,
  GOOGLE_READ_SCOPES,
  GOOGLE_WRITE_SCOPES,
  revokeToken,
  scopesAllowWrite,
  UpstreamError,
} from "./google";
import { isRouted, mcpLinkCovers, ROUTED_SERVICES, routeKey } from "./googleroute";
import {
  buildFreeagentAuthorizeRedirect,
  exchangeFreeagentCode,
  fetchCompanySubdomain,
  FreeAgentUpstreamError,
  staticClient,
} from "./freeagentapi";
import {
  defaultServiceToggles,
  FREEAGENT_ACCOUNT_SERVICE,
  GOOGLE_ACCOUNT_SERVICE,
  GOOGLE_MCP_ACCOUNT_SERVICE,
  isGoogleAccount,
  SERVICES,
} from "./registry";
import type { AccountInfo, AuditEntry } from "./vault";

// What a vault account row's ciphertext decrypts to. The refresh token is the
// link itself; the access token, its expiry and its issue time are the
// vault's cache (tokencache.ts TokenBroker), written only by the vault. A blob
// without them — every Google link made before the cache existed — simply
// refreshes on first use. FreeAgent access tokens live one hour and FreeAgent
// rotates the refresh token on every refresh; Google's live about an hour
// and Google never rotates.
export interface VaultBlob {
  refreshToken: string;
  accessToken?: string;
  expiresAt?: number; // epoch ms
  issuedAt?: number; // epoch ms; with expiresAt gives the lifetime the refresh margin is cut from
}

const SESSION_COOKIE = "gateway_session";
const NONCE_COOKIE = "gateway_login_nonce";
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_TTL_MS = 10 * 60 * 1000;

interface SessionPayload {
  kind: "session";
  email: string;
  exp: number;
}

interface LoginState {
  kind: "manage-login";
  nonce: string;
  exp: number;
}

/** The two Google clients an account can be linked through: REST, or Google's MCP servers. */
type GoogleLinkClient = "rest" | "mcp";

interface GoogleLinkConfig {
  accountService: string;
  clientId: string;
  clientSecret: string;
  scopes: string[];
}

/** Null when that client's secrets are not on this gateway. */
function googleLinkConfig(env: Env, client: GoogleLinkClient, write: boolean): GoogleLinkConfig | null {
  if (client !== "mcp") {
    return {
      accountService: GOOGLE_ACCOUNT_SERVICE,
      clientId: env.GWS_CLIENT_ID,
      clientSecret: env.GWS_CLIENT_SECRET,
      scopes: write ? GOOGLE_WRITE_SCOPES : GOOGLE_READ_SCOPES,
    };
  }
  if (!env.GOOGLE_MCP_CLIENT_ID || !env.GOOGLE_MCP_CLIENT_SECRET) return null;
  return {
    accountService: GOOGLE_MCP_ACCOUNT_SERVICE,
    clientId: env.GOOGLE_MCP_CLIENT_ID,
    clientSecret: env.GOOGLE_MCP_CLIENT_SECRET,
    scopes: write ? GOOGLE_MCP_WRITE_SCOPES : GOOGLE_MCP_READ_SCOPES,
  };
}

interface LinkState {
  kind: "link";
  owner: string; // the manage session's email — whose vault gets the account
  write: boolean;
  /** Which client the grant is for. Signed, so the callback cannot be steered to the other one. */
  client: GoogleLinkClient;
  nonce: string;
  exp: number;
}

interface FreeagentLinkState {
  kind: "link-freeagent";
  owner: string;
  nonce: string;
  exp: number;
}

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("cookie") ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return null;
}

function setCookie(name: string, value: string, maxAgeSeconds: number): string {
  return `${name}=${value}; Max-Age=${maxAgeSeconds}; Path=/; HttpOnly; Secure; SameSite=Lax`;
}

function clearCookie(name: string): string {
  return setCookie(name, "", 0);
}

export async function sessionEmail(request: Request, env: Env): Promise<string | null> {
  const token = getCookie(request, SESSION_COOKIE);
  if (!token) return null;
  const payload = await verifyToken<SessionPayload>(env.COOKIE_SECRET, token);
  if (!payload || payload.kind !== "session" || payload.exp < Date.now()) return null;
  // Removing an email from the allowlist revokes its live sessions too.
  if (!emailAllowed(payload.email, env.ALLOWED_EMAILS)) return null;
  return payload.email;
}


function renderCaller(caller: AuditEntry["caller"]): string {
  if (!caller) return `<span class="muted">—</span>`;
  const lines: string[] = [];
  if (caller.declared) lines.push(escapeHtml(caller.declared));
  const observed = [
    caller.sessionId && `session ${caller.sessionId}`,
    caller.toolUseId && `tool_use ${caller.toolUseId}`,
    caller.client,
    caller.userAgent && `UA ${caller.userAgent}`,
    caller.clientId && `client ${caller.clientId}`,
    ...Object.entries(caller.meta ?? {}).map(([key, value]) => `${key}=${value}`),
  ].filter((part): part is string => Boolean(part));
  if (observed.length > 0) lines.push(`<span class="muted mono">${escapeHtml(observed.join(" · "))}</span>`);
  return lines.length > 0 ? lines.join("<br>") : `<span class="muted">—</span>`;
}

function renderAuditRows(audit: AuditEntry[]): string {
  if (audit.length === 0) {
    return `<tr><td colspan="5" class="muted">No write calls recorded yet.</td></tr>`;
  }
  return audit
    .map(
      (entry) => `<tr>
      <td class="muted mono">${escapeHtml(new Date(entry.ts).toISOString().replace("T", " ").slice(0, 19))}</td>
      <td class="mono">${escapeHtml(entry.tool)}</td>
      <td>${pill(entry.status, entry.status === "ok" ? "ok" : entry.status === "error" ? "err" : "warn")}</td>
      <td>${renderCaller(entry.caller)}</td>
      <td class="muted mono">${escapeHtml(entry.summary)}</td>
    </tr>`,
    )
    .join("\n");
}

/** The route settings that say "mcp", by key. */
async function switchedRoutes(vault: { getSetting(key: string): Promise<string | null> }, accounts: AccountInfo[]): Promise<Set<string>> {
  const keys = accounts
    .filter((acct) => acct.service === GOOGLE_ACCOUNT_SERVICE)
    .flatMap((acct) => Object.keys(ROUTED_SERVICES).map((service) => routeKey(service, acct.label)));
  const values = await Promise.all(keys.map((key) => vault.getSetting(key)));
  return new Set(keys.filter((_, i) => values[i] === "mcp"));
}

// Which linked account a service resolves to, as a control. Gmail and Drive
// share the "google" namespace, so this is the difference between "my mail
// account" and "my Drive account" without linking anything twice.
function renderAccountPicker(
  svc: { id: string; accountService?: string },
  accounts: AccountInfo[],
  serviceAccounts: Record<string, string>,
): string {
  if (!svc.accountService) return `<span class="muted">—</span>`;
  const candidates = accounts.filter((acct) => acct.service === svc.accountService);
  if (candidates.length === 0) {
    const overMcp = isRouted(svc.id) && accounts.some((acct) => acct.service === GOOGLE_MCP_ACCOUNT_SERVICE);
    return `<span class="muted">${overMcp ? "through Google&#39;s MCP server" : "not linked"}</span>`;
  }
  const fallback = candidates.find((acct) => acct.isDefault)?.label ?? candidates[0]!.label;
  const pinned = serviceAccounts[svc.id] ?? "";
  // Access level rides along in the label: pinning a service to a read-only
  // grant is legitimate, but it should not be a surprise when a write fails.
  const describe = (acct: AccountInfo) =>
    isGoogleAccount(acct.service) && !scopesAllowWrite(acct.scopes)
      ? `${acct.label} (read-only)`
      : acct.label;
  const options = [
    `<option value=""${pinned === "" ? " selected" : ""}>default — ${escapeHtml(fallback)}</option>`,
    ...candidates.map(
      (acct) =>
        `<option value="${escapeHtml(acct.label)}"${acct.label === pinned ? " selected" : ""}>${escapeHtml(describe(acct))}</option>`,
    ),
  ].join("");
  return `<form method="post" action="/manage/service-account" class="field">
    <input type="hidden" name="service" value="${escapeHtml(svc.id)}">
    <select name="label" aria-label="Account for ${escapeHtml(svc.id)}">${options}</select>
    <button type="submit">Use</button>
  </form>`;
}

/**
 * For a service that can be reached over REST or Google's MCP server: which way
 * each account goes, and the button to change it. Only accounts linked through
 * both clients have a choice.
 */
function renderRoutes(svc: { id: string }, accounts: AccountInfo[], switched: Set<string>): string {
  if (!isRouted(svc.id)) return "";
  const linked = (service: string) => accounts.filter((acct) => acct.service === service);
  return linked(GOOGLE_ACCOUNT_SERVICE)
    .map((acct) => {
      const via = switched.has(routeKey(svc.id, acct.label)) ? "mcp" : "rest";
      const mcp = linked(GOOGLE_MCP_ACCOUNT_SERVICE).find((other) => other.label === acct.label);
      if (via === "rest" && !mcp) return "";
      const state = `<span class="muted">${escapeHtml(acct.label)}: ${via === "mcp" ? "Google&#39;s MCP server" : "REST"}</span>`;
      if (via === "rest" && !mcpLinkCovers(svc.id, mcp!.scopes)) return `<div>${state} <span class="muted">(re-link it for MCP to switch)</span></div>`;
      return `<form method="post" action="/manage/google-route" class="field">
    <input type="hidden" name="service" value="${escapeHtml(svc.id)}">
    <input type="hidden" name="label" value="${escapeHtml(acct.label)}">
    <input type="hidden" name="via" value="${via === "mcp" ? "rest" : "mcp"}">
    ${state}
    <button type="submit">${via === "mcp" ? "Go back to REST" : "Use Google&#39;s MCP server"}</button>
  </form>`;
    })
    .join("");
}

function renderManagePage(
  email: string,
  services: Record<string, boolean>,
  accounts: AccountInfo[],
  serviceAccounts: Record<string, string>,
  switched: Set<string>,
  audit: AuditEntry[],
  googleMcpAvailable: boolean,
  waitingApprovals: number,
): string {
  const serviceRows = SERVICES.map((svc) => {
    const enabled = services[svc.id] ?? svc.defaultEnabled;
    return `<tr>
      <td>
        <strong>${escapeHtml(svc.title)}</strong>
        ${svc.id === "whatsapp" ? ` <a href="/manage/whatsapp">bridge&nbsp;→</a>` : ""}
        <div class="muted">${escapeHtml(svc.description)}</div>
      </td>
      <td>${enabled ? pill("enabled", "ok") : pill("off")}</td>
      <td>${renderAccountPicker(svc, accounts, serviceAccounts)}${renderRoutes(svc, accounts, switched)}</td>
      <td><form method="post" action="/manage/services">
        <input type="hidden" name="service" value="${escapeHtml(svc.id)}">
        <input type="hidden" name="enabled" value="${enabled ? "0" : "1"}">
        <button type="submit">${enabled ? "Disable" : "Enable"}</button>
      </form></td>
    </tr>`;
  }).join("\n");

  const accountRows =
    accounts.length === 0
      ? `<tr><td colspan="4" class="muted">No linked accounts yet.</td></tr>`
      : accounts
          .map(
            (acct) => `<tr>
      <td>${escapeHtml(acct.service)}</td>
      <td class="mono">${escapeHtml(acct.label)}${acct.isDefault ? ` ${pill("default")}` : ""}</td>
      <td>${
        // Google links carry granted scopes; FreeAgent grants are always
        // full-access upstream (write tools are gated by the connector tier).
        isGoogleAccount(acct.service)
          ? scopesAllowWrite(acct.scopes)
            ? "read + write"
            : "read-only"
          : "full"
      }</td>
      <td class="actions" style="margin:0">
        ${
          acct.isDefault
            ? ""
            : `<form method="post" action="/manage/accounts">
          <input type="hidden" name="action" value="default">
          <input type="hidden" name="service" value="${escapeHtml(acct.service)}">
          <input type="hidden" name="label" value="${escapeHtml(acct.label)}">
          <button type="submit">Make default</button>
        </form>`
        }
        <form method="post" action="/manage/accounts">
          <input type="hidden" name="action" value="unlink">
          <input type="hidden" name="service" value="${escapeHtml(acct.service)}">
          <input type="hidden" name="label" value="${escapeHtml(acct.label)}">
          <button type="submit" class="danger">Unlink</button>
        </form>
      </td>
    </tr>`,
          )
          .join("\n");

  const approvals =
    googleMcpAvailable || waitingApprovals > 0
      ? `<section class="card">
  <h2>Approvals</h2>
  <p>${waitingApprovals > 0 ? pill(`${waitingApprovals} waiting`, "warn") : `<span class="muted">Nothing is waiting for you.</span>`}
  <a href="/manage/approvals">Open approvals&nbsp;→</a></p>
</section>`
      : "";

  return `${approvals}<section class="card">
  <h2>Services</h2>
  <p class="hint">What the connector offers. <strong>Disabling takes effect immediately</strong>,
  including in conversations already open — the check runs on every tool call. <strong>Enabling
  shows up the next time the client reads the tool list</strong>: the gateway builds the list
  fresh on every request, but a client keeps the one it read, so a service switched on now
  appears in a new conversation or after the connector's tools are refreshed. <strong>Account</strong> is which linked
  account the service resolves to when a tool is called without one — Gmail and Drive share a
  single Google link but need not share an account.</p>
  <div class="scroll"><table>
    <thead><tr><th>Service</th><th>Status</th><th>Account</th><th></th></tr></thead>
    <tbody>${serviceRows}</tbody>
  </table></div>
</section>

<section class="card">
  <h2>Linked accounts</h2>
  <div class="scroll"><table>
    <thead><tr><th>Namespace</th><th>Account</th><th>Access</th><th></th></tr></thead>
    <tbody>${accountRows}</tbody>
  </table></div>
  <div class="actions">
    <form method="post" action="/manage/link" class="field">
      <label class="check"><input type="checkbox" name="write" value="1"> write scopes</label>
      <button type="submit" class="primary">Link a Google account</button>
    </form>
    ${
      googleMcpAvailable
        ? `<form method="post" action="/manage/link" class="field">
      <input type="hidden" name="client" value="mcp">
      <label class="check"><input type="checkbox" name="write" value="1"> write scopes</label>
      <button type="submit">Link for Google's MCP servers</button>
    </form>`
        : ""
    }
    <form method="post" action="/manage/link-freeagent">
      <button type="submit">Link FreeAgent</button>
    </form>
  </div>
  <p class="hint" style="margin-bottom:0">Google's consent screen decides the account, and it must be
  on the gateway's allowlist; write scopes cover drafts, labels, filters and Drive edits. Calendar goes
  through Google's MCP servers, as does Drive for an account you switch, and that is a separate link (<span class="mono">google-mcp</span>), even for the same account. FreeAgent
  admits only the configured company. Relinking replaces a stored grant — that is how you change
  access level. WhatsApp is not an OAuth account: it is <a href="/manage/whatsapp">paired</a>
  instead.</p>
</section>

<section class="card">
  <h2>Audit log</h2>
  <p class="hint">Every write-tool call, including the ones refused for want of a confirmation and
  the ones the upstream rejected.</p>
  <div class="scroll"><table>
    <thead><tr><th>Time (UTC)</th><th>Tool</th><th>Status</th><th>Caller</th><th>Arguments</th></tr></thead>
    <tbody>${renderAuditRows(audit)}</tbody>
  </table></div>
</section>`;
}

/** The header's right-hand side once a session exists. */
function whoBar(email: string): string {
  return `<span>${escapeHtml(email)}</span>
    <form method="post" action="/manage/logout"><button type="submit">Sign out</button></form>`;
}

/** A bare outcome page — expired flows, upstream refusals, callback errors. */
function messagePage(message: string, status = 400): Response {
  return page("gateway", `<section class="card"><p class="warn">${message}</p></section>`, { status });
}

async function handleLogin(env: Env, url: URL): Promise<Response> {
  const nonce = randomToken();
  const state = await signToken(env.COOKIE_SECRET, {
    kind: "manage-login",
    nonce,
    exp: Date.now() + LOGIN_TTL_MS,
  } satisfies LoginState);
  const redirect = buildIdentityRedirect({
    clientId: env.GWS_CLIENT_ID,
    redirectUri: `${url.origin}/callback`,
    state: `m.${state}`,
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: redirect,
      "set-cookie": setCookie(NONCE_COOKIE, nonce, LOGIN_TTL_MS / 1000),
    },
  });
}

// Invoked from the worker's shared /callback route for "m."-prefixed states.
export async function handleManageCallback(
  request: Request,
  env: Env,
  url: URL,
  stateToken: string,
): Promise<Response> {
  const state = await verifyToken<LoginState>(env.COOKIE_SECRET, stateToken);
  if (!state || state.kind !== "manage-login" || state.exp < Date.now()) {
    return messagePage("Sign-in expired — <a href=\"/manage\">try again</a>.", 400);
  }
  if (getCookie(request, NONCE_COOKIE) !== state.nonce) {
    return messagePage("Sign-in did not originate here — <a href=\"/manage\">try again</a>.", 400);
  }
  const code = url.searchParams.get("code");
  if (!code) return messagePage("Google returned no code.", 400);

  let email: string;
  try {
    const accessToken = await exchangeIdentityCode({
      clientId: env.GWS_CLIENT_ID,
      clientSecret: env.GWS_CLIENT_SECRET,
      code,
      redirectUri: `${url.origin}/callback`,
    });
    email = await fetchUserEmail(accessToken);
  } catch (err) {
    const message = err instanceof UpstreamError ? err.message : "sign-in failed";
    return messagePage(`${escapeHtml(message)}`, 502);
  }
  if (!emailAllowed(email, env.ALLOWED_EMAILS)) {
    return messagePage("This gateway is not available for your Google account.", 403);
  }

  const session = await signToken(env.COOKIE_SECRET, {
    kind: "session",
    email,
    exp: Date.now() + SESSION_TTL_MS,
  } satisfies SessionPayload);
  const headers = new Headers({ location: "/manage" });
  headers.append("set-cookie", setCookie(SESSION_COOKIE, session, SESSION_TTL_MS / 1000));
  headers.append("set-cookie", clearCookie(NONCE_COOKIE));
  return new Response(null, { status: 302, headers });
}

// Account linking: a signed-in owner kicks off a real service-scope Google
// authorization; the approved account's refresh token lands encrypted in the
// owner's vault, labelled by the account's email.
async function handleLinkStart(request: Request, env: Env, url: URL, owner: string): Promise<Response> {
  const form = await request.formData();
  const write = form.get("write") === "1";
  const client: GoogleLinkClient = form.get("client") === "mcp" ? "mcp" : "rest";
  const config = googleLinkConfig(env, client, write);
  if (!config) return messagePage("The Google MCP client is not configured on this gateway.", 503);
  const nonce = randomToken();
  const state = await signToken(env.COOKIE_SECRET, {
    kind: "link",
    owner,
    write,
    client,
    nonce,
    exp: Date.now() + LOGIN_TTL_MS,
  } satisfies LinkState);
  const redirect = buildLinkRedirect({
    clientId: config.clientId,
    redirectUri: `${url.origin}/callback`,
    state: `l.${state}`,
    scopes: config.scopes,
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: redirect,
      "set-cookie": setCookie(NONCE_COOKIE, nonce, LOGIN_TTL_MS / 1000),
    },
  });
}

// Invoked from the worker's shared /callback route for "l."-prefixed states.
export async function handleLinkCallback(
  request: Request,
  env: Env,
  url: URL,
  stateToken: string,
): Promise<Response> {
  const state = await verifyToken<LinkState>(env.COOKIE_SECRET, stateToken);
  if (!state || state.kind !== "link" || state.exp < Date.now()) {
    return messagePage("Link flow expired — <a href=\"/manage\">try again</a>.", 400);
  }
  if (getCookie(request, NONCE_COOKIE) !== state.nonce) {
    return messagePage("Link did not originate here — <a href=\"/manage\">try again</a>.", 400);
  }
  // The vault being written must belong to the live manage session.
  const owner = await sessionEmail(request, env);
  if (!owner || owner !== state.owner) {
    return messagePage("Manage session expired — <a href=\"/manage\">sign in and retry</a>.", 403);
  }
  const upstreamError = url.searchParams.get("error");
  if (upstreamError) {
    return messagePage(`Google authorization failed: ${escapeHtml(upstreamError)}`, 403);
  }
  const code = url.searchParams.get("code");
  if (!code) return messagePage("Google returned no code.", 400);

  const config = googleLinkConfig(env, state.client, state.write);
  if (!config) return messagePage("The Google MCP client is not configured on this gateway.", 503);
  let label: string;
  let refreshToken: string;
  let linked: { accessToken: string; expiresAt: number };
  let scopes: string[];
  try {
    const result = await exchangeLinkCode({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      code,
      redirectUri: `${url.origin}/callback`,
      requestedScopes: config.scopes,
    });
    refreshToken = result.tokens.refreshToken;
    linked = { accessToken: result.tokens.accessToken, expiresAt: result.tokens.expiresAt };
    scopes = result.scopes;
    label = (await fetchUserEmail(result.tokens.accessToken)).trim().toLowerCase();
  } catch (err) {
    const message = err instanceof UpstreamError ? err.message : "link failed";
    return messagePage(`${escapeHtml(message)}`, 502);
  }
  // The linked account itself must be allowlisted, not just the owner.
  if (!emailAllowed(label, env.ALLOWED_EMAILS)) {
    await revokeToken(refreshToken);
    return messagePage("That Google account is not on this gateway's allowlist.", 403);
  }

  const key = await importVaultKey(env.VAULT_KEY);
  // The access token from the exchange is good for an hour: seed the vault's
  // cache with it so the first tool call needs no refresh.
  const issuedAt = Date.now();
  const ciphertext = await encryptJson(key, { refreshToken, ...linked, issuedAt } satisfies VaultBlob);
  await vaultFor(env, owner).putAccount(config.accountService, label, ciphertext, scopes);
  return new Response(null, {
    status: 302,
    headers: { location: "/manage", "set-cookie": clearCookie(NONCE_COOKIE) },
  });
}

// FreeAgent linking: no scope choice (FreeAgent OAuth has no scopes) and the
// account label is the company subdomain, gated against ALLOWED_COMPANY.
async function handleFreeagentLinkStart(env: Env, url: URL, owner: string): Promise<Response> {
  const nonce = randomToken();
  const state = await signToken(env.COOKIE_SECRET, {
    kind: "link-freeagent",
    owner,
    nonce,
    exp: Date.now() + LOGIN_TTL_MS,
  } satisfies FreeagentLinkState);
  const redirect = buildFreeagentAuthorizeRedirect({
    clientId: env.FREEAGENT_CLIENT_ID,
    redirectUri: `${url.origin}/callback`,
    state: `f.${state}`,
  });
  return new Response(null, {
    status: 302,
    headers: {
      location: redirect,
      "set-cookie": setCookie(NONCE_COOKIE, nonce, LOGIN_TTL_MS / 1000),
    },
  });
}

// Invoked from the worker's shared /callback route for "f."-prefixed states.
export async function handleFreeagentLinkCallback(
  request: Request,
  env: Env,
  url: URL,
  stateToken: string,
): Promise<Response> {
  const state = await verifyToken<FreeagentLinkState>(env.COOKIE_SECRET, stateToken);
  if (!state || state.kind !== "link-freeagent" || state.exp < Date.now()) {
    return messagePage("Link flow expired — <a href=\"/manage\">try again</a>.", 400);
  }
  if (getCookie(request, NONCE_COOKIE) !== state.nonce) {
    return messagePage("Link did not originate here — <a href=\"/manage\">try again</a>.", 400);
  }
  const owner = await sessionEmail(request, env);
  if (!owner || owner !== state.owner) {
    return messagePage("Manage session expired — <a href=\"/manage\">sign in and retry</a>.", 403);
  }
  const upstreamError = url.searchParams.get("error");
  if (upstreamError) {
    return messagePage(`FreeAgent authorization failed: ${escapeHtml(upstreamError)}`, 403);
  }
  const code = url.searchParams.get("code");
  if (!code) return messagePage("FreeAgent returned no code.", 400);

  let tokens;
  const issuedAt = Date.now();
  try {
    tokens = await exchangeFreeagentCode({
      clientId: env.FREEAGENT_CLIENT_ID,
      clientSecret: env.FREEAGENT_CLIENT_SECRET,
      code,
      redirectUri: `${url.origin}/callback`,
      now: issuedAt,
    });
  } catch (err) {
    const message = err instanceof FreeAgentUpstreamError ? err.message : "link failed";
    return messagePage(`${escapeHtml(message)}`, 502);
  }
  // Owner gate: the authorizing FreeAgent user must belong to the configured
  // company. A stranger's login succeeds upstream but no account is linked.
  const subdomain = await fetchCompanySubdomain(staticClient(tokens.accessToken));
  if (!subdomain || subdomain !== env.ALLOWED_COMPANY) {
    return messagePage("That FreeAgent account is not this gateway's company.", 403);
  }

  const key = await importVaultKey(env.VAULT_KEY);
  const ciphertext = await encryptJson(key, {
    refreshToken: tokens.refreshToken,
    accessToken: tokens.accessToken,
    expiresAt: tokens.expiresAt,
    issuedAt,
  } satisfies VaultBlob);
  await vaultFor(env, owner).putAccount(FREEAGENT_ACCOUNT_SERVICE, subdomain, ciphertext, []);
  return new Response(null, {
    status: 302,
    headers: { location: "/manage", "set-cookie": clearCookie(NONCE_COOKIE) },
  });
}

export async function handleManage(request: Request, env: Env, url: URL): Promise<Response> {
  if (url.pathname === "/manage/login" && request.method === "GET") {
    return handleLogin(env, url);
  }

  const email = await sessionEmail(request, env);

  if (url.pathname === "/manage/approvals" || url.pathname.startsWith("/manage/approvals/")) {
    return handleApprovalsManage(request, env, url, email);
  }

  if (url.pathname === "/manage/whatsapp" || url.pathname.startsWith("/manage/whatsapp/")) {
    return handleWhatsappManage(request, env, url, email);
  }

  if (url.pathname === "/manage/sms" || url.pathname.startsWith("/manage/sms/")) {
    return handleSmsManage(request, env, url, email);
  }

  if (url.pathname === "/manage" && request.method === "GET") {
    if (!email) {
      return page(
        "gateway",
        `<section class="card">
          <h2>Sign in</h2>
          <p class="hint">Services, linked accounts and the WhatsApp bridge are managed here.</p>
          <div class="actions"><a class="btn" href="/manage/login">Sign in with Google</a></div>
        </section>`,
      );
    }
    const vault = vaultFor(env, email);
    const config = await vault.getCatalogConfig(defaultServiceToggles());
    const audit = await vault.listAudit(50);
    return page(
      "gateway",
      renderManagePage(
        email,
        config.services,
        config.accounts,
        config.serviceAccounts,
        await switchedRoutes(vault, config.accounts),
        audit,
        googleLinkConfig(env, "mcp", false) !== null,
        await vault.countWaitingApprovals(Date.now()),
      ),
      { who: whoBar(email) },
    );
  }

  if (url.pathname === "/manage/service-account" && request.method === "POST") {
    if (!email) return new Response("not signed in", { status: 401 });
    const form = await request.formData();
    const service = form.get("service");
    const label = form.get("label");
    const def = SERVICES.find((svc) => svc.id === service);
    if (typeof service !== "string" || !def?.accountService || typeof label !== "string") {
      return new Response("unknown service", { status: 400 });
    }
    await vaultFor(env, email).setServiceAccount(service, def.accountService, label);
    return new Response(null, { status: 303, headers: { location: "/manage" } });
  }

  if (url.pathname === "/manage/google-route" && request.method === "POST") {
    if (!email) return new Response("not signed in", { status: 401 });
    const form = await request.formData();
    const [service, label, via] = [form.get("service"), form.get("label"), form.get("via")];
    if (typeof service !== "string" || !isRouted(service) || typeof label !== "string" || (via !== "rest" && via !== "mcp")) {
      return new Response("unknown service", { status: 400 });
    }
    const vault = vaultFor(env, email);
    if (via === "mcp") {
      const link = (await vault.listAccounts()).find((acct) => acct.service === GOOGLE_MCP_ACCOUNT_SERVICE && acct.label === label);
      if (!link || !mcpLinkCovers(service, link.scopes)) {
        return new Response("link this account for Google's MCP servers first", { status: 400 });
      }
    }
    await vault.setSetting(routeKey(service, label), via === "mcp" ? "mcp" : "");
    return new Response(null, { status: 303, headers: { location: "/manage" } });
  }

  if (url.pathname === "/manage/services" && request.method === "POST") {
    if (!email) return new Response("not signed in", { status: 401 });
    const form = await request.formData();
    const service = form.get("service");
    const enabled = form.get("enabled");
    if (typeof service !== "string" || !SERVICES.some((svc) => svc.id === service)) {
      return new Response("unknown service", { status: 400 });
    }
    await vaultFor(env, email).setServiceEnabled(service, enabled === "1");
    return new Response(null, { status: 303, headers: { location: "/manage" } });
  }

  if (url.pathname === "/manage/link" && request.method === "POST") {
    if (!email) return new Response("not signed in", { status: 401 });
    return handleLinkStart(request, env, url, email);
  }

  if (url.pathname === "/manage/link-freeagent" && request.method === "POST") {
    if (!email) return new Response("not signed in", { status: 401 });
    return handleFreeagentLinkStart(env, url, email);
  }

  if (url.pathname === "/manage/accounts" && request.method === "POST") {
    if (!email) return new Response("not signed in", { status: 401 });
    const form = await request.formData();
    const action = form.get("action");
    const service = form.get("service");
    const label = form.get("label");
    if (typeof service !== "string" || typeof label !== "string" || service === "" || label === "") {
      return new Response("missing service or label", { status: 400 });
    }
    const vault = vaultFor(env, email);
    if (action === "default") {
      await vault.setDefaultAccount(service, label);
    } else if (action === "unlink") {
      // Google grants get revoked upstream first (best-effort) so no live
      // refresh token dangles after the vault row is gone. FreeAgent has no
      // revocation endpoint — revoke from the FreeAgent app settings if
      // needed.
      if (isGoogleAccount(service)) {
        const acct = await vault.getAccount(service, label);
        if (acct) {
          try {
            const key = await importVaultKey(env.VAULT_KEY);
            const blob = await decryptJson<VaultBlob>(key, acct.ciphertext);
            await revokeToken(blob.refreshToken);
          } catch {
            // an undecryptable row still gets deleted below
          }
        }
      }
      await vault.deleteAccount(service, label);
      // After the row, so nothing new can be staged from the account meanwhile.
      try {
        await stagingFor(env, email).deleteFrom(accountOrigin(service, label));
      } catch {
        return messagePage(
          "The account is unlinked, but files staged from it could not be deleted. They expire within 7 days. " +
            "<a href=\"/manage\">Back</a>.",
          502,
        );
      }
    } else {
      return new Response("unknown action", { status: 400 });
    }
    return new Response(null, { status: 303, headers: { location: "/manage" } });
  }

  if (url.pathname === "/manage/logout" && request.method === "POST") {
    return new Response(null, {
      status: 303,
      headers: { location: "/manage", "set-cookie": clearCookie(SESSION_COOKIE) },
    });
  }

  return new Response("not found", { status: 404 });
}
