// /manage/approvals — where the owner decides on calls Google holds for
// approval (approvals.ts). The only place in the gateway that can.
//
// What a request says comes from an agent and from Google, and may quote
// strangers' text, so all of it is shown as escaped plain text. The exact
// arguments are shown under Google's summary, because they are what will run.

import { escapeHtml } from "@toolbox/mcp-shared";
import { Approvals, isRefusal, type Approval } from "./approvals";
import { vaultFor, type Env } from "./env";
import { GOOGLE_MCP_SERVERS } from "./googlemcp";
import { notice, page, pill } from "./html";
import { googleMcpClientForUser } from "./users";

const TONES = { waiting: "warn", deciding: "warn", done: "ok", refused: "idle", expired: "idle", failed: "err" } as const;

/** Applies to every later call of that tool, whoever it reaches. */
const isToolWide = (choice: string) => choice === "ALLOW_TOOL_ALWAYS";

const time = (ms: number) => `${new Date(ms).toISOString().replace("T", " ").slice(0, 16)} UTC`;

function choiceForm(id: string, choice: { value: string; label: string }, style: string): string {
  return `<form method="post" action="/manage/approvals">
    <input type="hidden" name="id" value="${escapeHtml(id)}">
    <input type="hidden" name="choice" value="${escapeHtml(choice.value)}">
    <button type="submit" class="${style}">${escapeHtml(choice.label)}</button>
  </form>`;
}

function renderWaiting(approval: Approval): string {
  const { id, account, tool, call, expiresAt } = approval;
  const { message, title, options } = call.prompt;
  const toolWide = options.filter((option) => isToolWide(option.value));
  const others = options.filter((option) => !isToolWide(option.value));
  const style = (value: string) => (isRefusal(value) ? "danger" : value === "ALLOW_ONCE" ? "primary" : "");
  return `<section class="card">
    <h2>${escapeHtml(GOOGLE_MCP_SERVERS[call.server].title)} · ${escapeHtml(tool)}</h2>
    <p class="hint">As <span class="mono">${escapeHtml(account)}</span>. Lapses ${time(expiresAt)}.</p>
    <pre class="log" style="white-space:pre-wrap">${escapeHtml(message)}</pre>
    <details><summary>Exactly what will run</summary>
      <pre class="log" style="white-space:pre-wrap">${escapeHtml(JSON.stringify(call.args, null, 2))}</pre>
    </details>
    <p><strong>${escapeHtml(title)}</strong></p>
    <div class="actions">${others.map((option) => choiceForm(id, option, style(option.value))).join("")}</div>
    ${toolWide
      .map(
        (option) => `<details style="margin-top:.9rem"><summary class="muted">Stop asking for this tool</summary>
      <p class="warn">Every agent on this gateway could then use ${escapeHtml(tool)} with anyone and on anything, without asking you, for 90 days.</p>
      ${choiceForm(id, option, "danger")}
    </details>`,
      )
      .join("")}
  </section>`;
}

function renderPage(approvals: Approval[]): string {
  const waiting = approvals.filter((approval) => approval.status === "waiting");
  const past = approvals.filter((approval) => approval.status !== "waiting");
  const rows = past
    .map(
      (approval) => `<tr>
      <td class="muted mono nowrap">${time(approval.createdAt)}</td>
      <td class="mono">${escapeHtml(approval.tool)}</td>
      <td>${pill(approval.status, TONES[approval.status])}</td>
      <td class="muted">${escapeHtml(approval.problem ?? "")}</td>
    </tr>`,
    )
    .join("");
  return `${
    waiting.length > 0
      ? waiting.map(renderWaiting).join("")
      : `<section class="card"><h2>Waiting for you</h2><p class="hint">Nothing is waiting.</p></section>`
  }
  ${
    past.length > 0
      ? `<section class="card"><h2>Decided</h2><div class="scroll"><table>
        <thead><tr><th>Asked</th><th>Tool</th><th>Outcome</th><th></th></tr></thead><tbody>${rows}</tbody>
      </table></div></section>`
      : ""
  }
  <p class="hint">Google asks for these, not the gateway. A choice to always allow is kept by Google for 90 days, covers every
  agent on this gateway, and can be removed in
  <a href="https://studio.workspace.google.com/settings">Workspace Studio settings</a>.</p>`;
}

// Being framed by another page could trick the owner into a click.
const HEADERS = { "content-security-policy": "frame-ancestors 'none'", "x-frame-options": "DENY", "cache-control": "no-store" };

export async function handleApprovalsManage(request: Request, env: Env, url: URL, email: string | null): Promise<Response> {
  if (url.pathname !== "/manage/approvals") return new Response("not found", { status: 404 });
  if (request.method !== "GET" && request.method !== "POST") return new Response("method not allowed", { status: 405 });
  if (!email) {
    if (request.method === "POST") return new Response("not signed in", { status: 401 });
    return page(
      "gateway",
      `<section class="card"><h2>Sign in</h2><p class="hint">Sign in, then open this page again to see what is waiting.</p>
       <div class="actions"><a class="btn" href="/manage/login">Sign in with Google</a></div></section>`,
      { section: "approvals", headers: HEADERS },
    );
  }

  const vault = vaultFor(env, email);
  const approvals = new Approvals(vault, env.VAULT_KEY);
  let message = "";
  if (request.method === "POST") {
    // The session cookie is SameSite=Lax, which still admits other sites under
    // the same registrable domain. An approval must come from this very page.
    if (request.headers.get("origin") !== url.origin) return new Response("wrong origin", { status: 403 });
    const form = await request.formData();
    const id = String(form.get("id") ?? "");
    const choice = String(form.get("choice") ?? "");
    try {
      const decided = await approvals.decide(id, choice, ({ service, account }) => googleMcpClientForUser(env, email, service, account));
      message =
        decided.status === "done"
          ? "Approved, and done."
          : decided.status === "refused"
            ? "Not allowed. Nothing was changed."
            : decided.status === "waiting"
              ? "Google asked again; please decide once more."
              : `This failed: ${decided.problem}`;
      await vault
        .appendAudit({
          ts: Date.now(),
          tool: `approval: ${decided.tool}`,
          summary: `${choice} for request ${id}`,
          status: decided.status === "failed" ? "error" : decided.status === "done" ? "ok" : decided.status,
          caller: { declared: "the owner, on /manage/approvals" },
        });
    } catch (err) {
      message = `This failed: ${err instanceof Error ? err.message : "unexpected error"}`;
    }
  }
  return page("gateway", `<a class="back" href="/manage">← gateway</a>${notice(message)}${renderPage(await approvals.list())}`, {
    section: "approvals",
    headers: HEADERS,
  });
}
