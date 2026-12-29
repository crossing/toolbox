// Asks the owner in the chat, for a client that can show the question.
//
// Google holds a call, approvals.ts keeps it, and here the tool answers with
// Google's question (MCP "input_required", 2026-07-28) instead of
// `waiting_for_approval`. The client shows it and repeats the tool call with
// the answer; that repeat never reaches the tool. It only decides the call
// that was kept, so changed arguments change nothing.
//
// Google asks with a list of choices. Claude Code draws that as a field to fill
// in above its own Accept and Decline, which is two questions for one decision.
// So here Accept is Google's "allow once" and Decline its "don't allow", and an
// "always allow" for one recipient or file is an optional tick box.
//
// The gateway cannot see who answered. A client whose agent can answer its own
// prompts, such as Claude Code with an Elicitation hook, can approve for the
// owner. The owner chose this for the convenience. What limits it:
//  - "always allow this tool" is offered only on /manage/approvals, so an
//    answer here covers one call, or one recipient or file;
//  - the state is signed and names the owner, the client, the tool and the
//    kept call, so an approval id alone is not enough to decide it;
//  - every decision made here is in the audit log as made in the chat.
//
// A question nobody saw is not a refusal. Clients can cancel or decline at once
// by themselves, for instance in a scheduled run; then the call stays on the page.

import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { APPROVAL_TTL_MS, isRefusal, isToolWide, report, type Approval, type Approvals } from "./approvals";
import { callerFromContext, type CallerInfo } from "./caller";
import { GOOGLE_MCP_SERVERS, GoogleMcpError, type GoogleMcpClient } from "./googlemcp";
import { asError, asResult, WAITING_META } from "./toolutil";

const KEY = "approval";
const ALWAYS = "always";
/** A decline sooner than this came from the client, not from someone reading. */
const TOO_FAST_MS = 3000;
/** Claude shows at most this much, and a question cut short is not informed consent. */
const MAX_MESSAGE = 4000;
/** Enough of a forward's text for its recipient, subject, attachments and note, which come first. */
const OWN_FORWARD_CHARS = 700;
/** As long as the kept call. Claude Code leaves a question open until it is answered, so a late answer must still count. */
const TTL_SECONDS = APPROVAL_TTL_MS / 1000;

interface State {
  id: string;
  tool: string;
  askedAt: number;
}

export interface ChatApprovalOptions {
  approvals: Approvals;
  url: string;
  email: string;
  secret: string;
  client(approval: Approval): Promise<GoogleMcpClient>;
  /** Where the gateway has mail sent to itself (mailfetch.ts), if anywhere. */
  ownAddress?: string;
  audit(tool: string, summary: string, status: "ok" | "error" | "waiting" | "refused", caller?: CallerInfo): Promise<void>;
}

/** Sealed for one owner and one OAuth client. */
export function approvalStateCodec(secret: string, email: string) {
  return createRequestStateCodec<State>({
    key: `gateway approval request state\n${secret}`,
    ttlSeconds: TTL_SECONDS,
    bind: (ctx) => `${email}\n${ctx.http?.authInfo?.clientId ?? ""}`,
  });
}

/** Whether this very call came from a client that can show a form. */
function canAsk(ctx: ServerContext | undefined): ctx is ServerContext {
  // Only 2026-07-28 requests carry an envelope. Before it, a stateless server cannot ask.
  const envelope = ctx?.mcpReq?.envelope as Record<string, ClientCapabilities | undefined> | undefined;
  const elicitation = envelope?.[CLIENT_CAPABILITIES_META_KEY]?.elicitation;
  return elicitation !== undefined && (elicitation.form !== undefined || Object.keys(elicitation).length === 0);
}

/** Google writes Markdown; clients show plain text. Link targets stay visible. */
const plain = (text: string) =>
  text
    .replaceAll("**", "")
    .replace(/\[([^\]\n]*)\]\((https?:[^)\s]*)\)/g, "$1 ($2)")
    .replace(/\\([\\`*_{}[\]()<>#+.!|~-])/g, "$1");

/** Whether this only sends a mail to the gateway itself. Only Gmail has a `forward`. */
function isOwnForward({ call: { tool, args } }: Approval, ownAddress?: string): boolean {
  const { to, cc, bcc } = args;
  const none = (list: unknown) => list === undefined || (Array.isArray(list) && list.length === 0);
  return !!ownAddress && tool === "forward" && Array.isArray(to) && to.length === 1 && to[0] === ownAddress && none(cc) && none(bcc);
}

/**
 * Google quotes the whole mail when one is forwarded, which can be too long for
 * the chat. The end is left out, and said to be, only when nobody but the
 * gateway gets the mail.
 */
function shown(approval: Approval, url: string, ownAddress?: string): string {
  const text = plain(approval.call.prompt.message);
  if (text.length <= OWN_FORWARD_CHARS || !isOwnForward(approval, ownAddress)) return text;
  return `${text.slice(0, OWN_FORWARD_CHARS)}…\n\n[The rest of the quoted mail is on ${url}. This goes only to the gateway's own address, to fetch the attachments.]`;
}

/** What Accept, Decline and the tick box stand for, or null if Google's choices do not fit that. */
function choices({ call }: Approval) {
  const { options } = call.prompt;
  const refuse = options.find((option) => isRefusal(option.value));
  if (!refuse || !options.some((option) => option.value === "ALLOW_ONCE")) return null;
  const lasting = options.filter((o) => !isRefusal(o.value) && o.value !== "ALLOW_ONCE" && !isToolWide(o.value));
  return { refuse: refuse.value, always: lasting.length === 1 ? lasting[0] : undefined };
}

function question(approval: Approval, url: string, ownAddress?: string) {
  const offered = choices(approval);
  const { title } = approval.call.prompt;
  const text = `${GOOGLE_MCP_SERVERS[approval.call.server].title} · ${approval.tool}, as ${approval.account}\n\n${shown(approval, url, ownAddress)}\n\n${title}`;
  if (!offered || text.length > MAX_MESSAGE) {
    // Nothing of the question itself: it can quote a mail.
    const values = approval.call.prompt.options.map((option) => option.value).join(",").slice(0, 300);
    console.warn(`${approval.tool}: cannot be asked in the chat, only on the page (${text.length} characters, choices ${values})`);
    return null;
  }
  const { always } = offered;
  return inputRequired.elicit({
    message: text,
    requestedSchema: { type: "object", properties: always ? { [ALWAYS]: { type: "boolean", title: always.label, default: false } } : {} },
  });
}

/** Google's choice for what the client sent back; undefined if nobody decided. */
function chosen(approval: Approval, state: State, ctx: ServerContext): string | undefined {
  const offered = choices(approval);
  const answer = inputResponse(ctx.mcpReq.inputResponses, KEY);
  if (!offered || answer.kind !== "elicit") return undefined;
  if (answer.action === "decline") return Date.now() - state.askedAt < TOO_FAST_MS ? undefined : offered.refuse;
  if (answer.action !== "accept") return undefined;
  return offered.always && answer.content?.[ALWAYS] === true ? offered.always.value : "ALLOW_ONCE";
}

type Handler = (args: unknown, ctx: ServerContext) => Promise<{ _meta?: Record<string, unknown> }>;

/** Goes outside auditedServer, so that a repeat with an answer never runs the tool again. */
export function askingServer(server: McpServer, options: ChatApprovalOptions): McpServer {
  const { approvals, url } = options;
  const codec = approvalStateCodec(options.secret, options.email);

  const ask = async (approval: Approval, tool: string, ctx: ServerContext) => {
    const request = question(approval, url, options.ownAddress);
    if (!request) return null;
    return inputRequired({ inputRequests: { [KEY]: request }, requestState: await codec.mint({ id: approval.id, tool, askedAt: Date.now() }, ctx) });
  };

  const settle = async (state: State, tool: string, ctx: ServerContext) => {
    const approval = state.tool === tool ? await approvals.get(state.id) : null;
    if (!approval) return asError(new GoogleMcpError("No such approval request."));
    const choice = chosen(approval, state, ctx);
    // Nobody decided here, or it was decided on the page meanwhile: say how it stands.
    if (!choice || approval.status !== "waiting") return asResult(report(approval, url));

    const decided = await approvals.decide(approval.id, choice, options.client);
    try {
      const status = ({ done: "ok", failed: "error", refused: "refused" } as const)[decided.status as string] ?? "waiting";
      await options.audit(`approval: ${decided.tool}`, `${choice} for request ${decided.id}, answered in the chat`, status, callerFromContext(ctx));
    } catch {
      // audit is best-effort
    }
    // Google can ask again, for instance when its question had gone stale.
    const again = decided.status === "waiting" && canAsk(ctx) ? await ask(decided, tool, ctx) : null;
    return again ?? asResult(report(decided, url));
  };

  const registerTool = (name: string, config: unknown, handler: Handler) => {
    const wrapped = async (args: unknown, ctx: ServerContext) => {
      const state = ctx?.mcpReq?.requestState?.<State>();
      if (state !== undefined) return settle(state, name, ctx).catch(asError);
      const result = await handler(args, ctx);
      const id = result?._meta?.[WAITING_META];
      if (typeof id !== "string" || !canAsk(ctx)) return result;
      // The call is kept either way, so if asking fails the page still has it.
      try {
        const approval = await approvals.get(id);
        return (approval && (await ask(approval, name, ctx))) ?? result;
      } catch {
        return result;
      }
    };
    return (server.registerTool as unknown as (n: string, c: unknown, h: typeof wrapped) => unknown)(name, config, wrapped);
  };
  return { registerTool } as unknown as McpServer;
}
