// Client for Google's own Workspace MCP servers. From 2027-02-01 Google's
// terms require agents to reach a consumer account this way rather than over
// REST, so the gateway calls them on its clients' behalf and keeps its own
// tool names (calendar.ts).
//
// The servers are stateless Streamable HTTP: no initialize, no session, one
// POST per call. Each request repeats the protocol version, and names its
// method and tool in headers as well as in the body. Google's guide leaves
// those two headers out, but its servers refuse a call without them (-32020).
//
// Google can hold a call until the account's owner approves it: deletes always,
// changes that reach other people usually. This client cannot carry an approval
// yet, so it does not declare the elicitation capability. Google then refuses
// such a call outright, and nothing here ever answers a prompt for the owner.

import { boundFetch, type Fetcher } from "@toolbox/mcp-shared";
import type { GoogleTokenProvider } from "./googleapi";

const PROTOCOL_VERSION = "2026-07-28";
const TIMEOUT_MS = 30_000;
const MISSING_CLIENT_CAPABILITY = -32021;

export const GOOGLE_MCP_SERVERS = {
  calendar: { url: "https://calendarmcp.googleapis.com/mcp/v1", title: "Google Calendar" },
} as const;

export type GoogleMcpServer = keyof typeof GOOGLE_MCP_SERVERS;

/** Every message is written for the model and safe to show it. */
export class GoogleMcpError extends Error {}

/** Google wants the account's owner to approve this call. Nothing was changed. */
export class GoogleApprovalRequiredError extends GoogleMcpError {
  constructor(title: string) {
    super(
      `${title} needs the account owner's approval for this action, and the gateway cannot pass that on yet. ` +
        "Nothing was changed. Ask the owner to do it in the app; do not retry.",
    );
  }
}

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value);

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The JSON-RPC reply to `id`, from a plain JSON body or an SSE one. */
export function parseReply(body: string, contentType: string, id: string): Json | null {
  const candidates = contentType.toLowerCase().includes("text/event-stream")
    ? body.split(/\r\n\r\n|\n\n|\r\r/).map((event) =>
        event
          .split(/\r\n|\n|\r/)
          .filter((line) => line.startsWith("data:"))
          .map((line) => line.slice(5).replace(/^ /, ""))
          .join("\n"),
      )
    : [body];
  for (const candidate of candidates) {
    const message = parseJson(candidate);
    if (!isObject(message) || !("result" in message || "error" in message)) continue;
    // A server that could not read the request answers with a null id.
    if (message.id === id || (message.id == null && "error" in message)) return message;
  }
  return null;
}

function contentText(result: Json): string {
  if (!Array.isArray(result.content)) return "";
  return result.content
    .map((block) => (isObject(block) && block.type === "text" && typeof block.text === "string" ? block.text : ""))
    .filter((text) => text !== "")
    .join("\n");
}

const clip = (text: string) => (text.length > 500 ? `${text.slice(0, 500)}…` : text);

export class GoogleMcpClient {
  constructor(
    private tokens: GoogleTokenProvider,
    private fetcher: Fetcher = boundFetch,
  ) {}

  /** Calls one tool and returns its structured result, or its text when that is all there is. */
  async callTool(server: GoogleMcpServer, name: string, args: Json): Promise<unknown> {
    const { url, title } = GOOGLE_MCP_SERVERS[server];
    const id = crypto.randomUUID();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "gateway-mcp", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    });

    const { status, contentType, text } = await this.post(url, title, name, body);
    const reply = parseReply(text, contentType, id);

    // Error replies come with a non-2xx status too, and their JSON-RPC body
    // says more than the status does.
    if (isObject(reply?.error)) {
      if (reply.error.code === MISSING_CLIENT_CAPABILITY) throw new GoogleApprovalRequiredError(title);
      const message = typeof reply.error.message === "string" ? clip(reply.error.message) : "no detail";
      throw new GoogleMcpError(`${title} refused the call: ${message}`);
    }
    if (status === 401) {
      throw new GoogleMcpError(`${title} rejected the access token (401). Re-link this account on the management page.`);
    }
    if (status === 403) {
      throw new GoogleMcpError(
        `${title} refused access (403). Either the account was linked without the permission this needs, or the MCP ` +
          "service is not enabled in the gateway's Google Cloud project.",
      );
    }
    if (status === 429) {
      throw new GoogleMcpError(`${title} is rate limiting the gateway (429). Its request allowance is shared by every agent; try later.`);
    }
    if (status < 200 || status > 299) {
      // Google also answers a bad request with a tool result under a non-2xx status.
      const detail = isObject(reply?.result) ? clip(contentText(reply.result)) : "";
      throw new GoogleMcpError(`${title} request failed (status ${status})${detail && `: ${detail}`}`);
    }
    if (!isObject(reply?.result)) throw new GoogleMcpError(`${title} sent a reply the gateway could not read. ${UNSURE}`);

    const result = reply.result;
    // Not expected while the capability is undeclared, but it must never read as success.
    if (result.resultType === "input_required") throw new GoogleApprovalRequiredError(title);
    if (result.resultType !== undefined && result.resultType !== "complete") {
      throw new GoogleMcpError(`${title} did not complete the call. ${UNSURE}`);
    }
    const output = contentText(result);
    if (result.isError === true) throw new GoogleMcpError(`${title}: ${clip(output) || "the call failed without a reason"}`);
    return result.structuredContent ?? parseJson(output) ?? { text: output };
  }

  private async post(url: string, title: string, name: string, body: string) {
    const signal = AbortSignal.timeout(TIMEOUT_MS);
    const send = (token: string) =>
      this.fetcher(url, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": PROTOCOL_VERSION,
          "mcp-method": "tools/call",
          "mcp-name": name,
        },
        body,
        signal,
      });
    const read = async (token: string) => {
      try {
        const response = await send(token);
        return {
          status: response.status,
          contentType: response.headers.get("content-type") ?? "",
          text: await response.text(),
        };
      } catch {
        // The request may have been acted on before the connection was lost.
        throw new GoogleMcpError(`${title} ${signal.aborted ? "did not answer in time" : "could not be reached"}. ${UNSURE}`);
      }
    };
    const token = await this.tokens.token();
    const first = await read(token);
    // A 401 is refused before the tool runs, so it is the one reply safe to replay.
    if (first.status !== 401 || !this.tokens.invalidate) return first;
    return read(await this.tokens.invalidate(token));
  }
}

const UNSURE = "If this was a change, check whether it was made before trying again.";
