// Asks the owner in the chat, for a client that can show the question.
//
// Google holds a call, approvals.ts keeps it, and here the tool answers with
// Google's own question (MCP "input_required", 2026-07-28) instead of
// `waiting_for_approval`. The client shows it and repeats the tool call with
// the choice; that repeat never reaches the tool. It only decides the call
// that was kept, so changed arguments change nothing.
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
// A question nobody answered is not a refusal. Clients also decline or cancel
// by themselves, for instance in a scheduled run, so the call stays on the page.

import {
  CLIENT_CAPABILITIES_META_KEY,
  createRequestStateCodec,
  inputRequired,
  inputResponse,
  type ClientCapabilities,
  type McpServer,
  type ServerContext,
} from "@modelcontextprotocol/server";
import { isRefusal, isToolWide, report, type Approval, type Approvals } from "./approvals";
import { callerFromContext, type CallerInfo } from "./caller";
import { GOOGLE_MCP_SERVERS, GoogleMcpError, type GoogleMcpClient } from "./googlemcp";
import { asError, asResult, WAITING_META } from "./toolutil";

const KEY = "approval_choice";
/** Claude shows at most this much, and a question cut short is not informed consent. */
const MAX_MESSAGE = 4000;
/** Clients give up within minutes; after that the page is still there for 7 days. */
const TTL_SECONDS = 10 * 60;

interface State {
  id: string;
  tool: string;
}

export interface ChatApprovalOptions {
  approvals: Approvals;
  url: string;
  email: string;
  secret: string;
  client(approval: Approval): Promise<GoogleMcpClient>;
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
const plain = (text: string) => text.replaceAll("**", "").replace(/\[([^\]\n]*)\]\((https?:[^)\s]*)\)/g, "$1 ($2)");

function question(approval: Approval) {
  const { message, title, options } = approval.call.prompt;
  const offered = options.filter((option) => !isToolWide(option.value));
  const text = `${GOOGLE_MCP_SERVERS[approval.call.server].title} · ${approval.tool}, as ${approval.account}\n\n${plain(message)}`;
  const fits = text.length <= MAX_MESSAGE && offered.some((o) => isRefusal(o.value)) && offered.some((o) => !isRefusal(o.value));
  if (!fits) return null;
  return inputRequired.elicit({
    message: text,
    // The shape Google's own servers send, which clients turn into buttons.
    requestedSchema: {
      type: "object",
      required: [KEY],
      properties: { [KEY]: { type: "string", title, enum: offered.map((o) => o.value), enumNames: offered.map((o) => o.label) } },
    },
  });
}

type Handler = (args: unknown, ctx: ServerContext) => Promise<{ _meta?: Record<string, unknown> }>;

/** Goes outside auditedServer, so that a repeat with an answer never runs the tool again. */
export function askingServer(server: McpServer, options: ChatApprovalOptions): McpServer {
  const { approvals, url } = options;
  const codec = approvalStateCodec(options.secret, options.email);

  const ask = async (approval: Approval, tool: string, ctx: ServerContext) => {
    const request = question(approval);
    if (!request) return null;
    return inputRequired({ inputRequests: { [KEY]: request }, requestState: await codec.mint({ id: approval.id, tool }, ctx) });
  };

  const settle = async (state: State, tool: string, ctx: ServerContext) => {
    const approval = state.tool === tool ? await approvals.get(state.id) : null;
    if (!approval) return asError(new GoogleMcpError("No such approval request."));
    const answer = inputResponse(ctx.mcpReq.inputResponses, KEY);
    const choice = answer.kind === "elicit" && answer.action === "accept" ? answer.content?.[KEY] : undefined;
    // Nobody chose, or it was decided on the page meanwhile: say how it stands.
    if (typeof choice !== "string" || approval.status !== "waiting") return asResult(report(approval, url));
    if (isToolWide(choice)) return asResult({ ...report(approval, url), note: "That choice can only be made on the approvals page." });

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
