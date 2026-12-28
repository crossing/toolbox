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
// changes that reach other people usually. Given somewhere to keep such a call
// (`hold`, approvals.ts), the client declares the elicitation capability and
// hands the prompt over. Without one it declares nothing and Google refuses the
// call. Only answer() replies to a prompt, and only with a choice the owner made.

import { boundFetch, type Fetcher } from "@toolbox/mcp-shared";

/**
 * What the client draws access tokens from: tokencache.ts VaultTokenSource,
 * inside the gateway. `invalidate` is optional: given the token Google just
 * refused with a 401, it returns a fresh one.
 */
export interface GoogleTokenProvider {
  token(): Promise<string>;
  invalidate?(failed: string): Promise<string>;
}

const PROTOCOL_VERSION = "2026-07-28";
const TIMEOUT_MS = 30_000;
/** For a call that carries a file, either way: Gmail takes over 30 s for a 9 MB attachment. */
const FILE_TIMEOUT_MS = 150_000;
const FILE_BODY_CHARS = 500_000;
const MISSING_CLIENT_CAPABILITY = -32021;

export const GOOGLE_MCP_SERVERS = {
  calendar: { url: "https://calendarmcp.googleapis.com/mcp/v1", title: "Google Calendar" },
  drive: { url: "https://drivemcp.googleapis.com/mcp/v1", title: "Google Drive" },
  gmail: { url: "https://gmailmcp.googleapis.com/mcp/v1", title: "Gmail" },
} as const;

export type GoogleMcpServer = keyof typeof GOOGLE_MCP_SERVERS;

/** Every message is written for the model and safe to show it. */
export class GoogleMcpError extends Error {}

/** Google wants the account's owner to approve this call, and there is no way to ask them. Nothing was changed. */
export class GoogleApprovalRequiredError extends GoogleMcpError {
  constructor(title: string) {
    super(
      `${title} needs the account owner's approval for this action, and the gateway could not pass that on. ` +
        "Nothing was changed. Ask the owner to do it in the app; do not retry.",
    );
  }
}

/**
 * The call is being kept until the owner decides. Thrown, so that a tool made of
 * several calls stops here rather than carrying on as if this one had run;
 * toolutil.ts turns it into an ordinary answer.
 */
export class ApprovalPendingError extends GoogleMcpError {
  constructor(
    readonly approvalId: string,
    readonly url: string,
  ) {
    super("waiting for the account owner's approval; nothing was changed yet");
  }
}

/** Google's question, as its form describes it. */
export interface ApprovalPrompt {
  message: string;
  title: string;
  options: { value: string; label: string }[];
  /** Where the answer goes in the reply. */
  requestKey: string;
  field: string;
}

/** A call Google is holding, with all it takes to repeat it exactly. */
export interface HeldCall {
  server: GoogleMcpServer;
  tool: string;
  args: Json;
  prompt: ApprovalPrompt;
  requestState?: string;
}

/** Keeps a held call for the owner; returns its id and where they can decide. */
export type HoldCall = (call: HeldCall) => Promise<{ id: string; url: string }>;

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

/** The question in an input_required result, or null if it is not a single choice. */
function readPrompt(result: Json): ApprovalPrompt | null {
  const requests = Object.entries(isObject(result.inputRequests) ? result.inputRequests : {});
  if (requests.length !== 1) return null;
  const [requestKey, request] = requests[0]!;
  if (!isObject(request) || request.method !== "elicitation/create" || !isObject(request.params)) return null;
  const { mode, message, requestedSchema } = request.params;
  const properties = isObject(requestedSchema) && isObject(requestedSchema.properties) ? Object.entries(requestedSchema.properties) : [];
  if (mode !== "form" || properties.length !== 1) return null;
  const [field, schema] = properties[0]!;
  if (!isObject(schema) || !Array.isArray(schema.enum) || !schema.enum.every((value) => typeof value === "string")) return null;
  const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
  return {
    message: typeof message === "string" ? message : "",
    title: typeof schema.title === "string" ? schema.title : "Allow this action?",
    options: (schema.enum as string[]).map((value, i) => ({ value, label: typeof names[i] === "string" ? names[i] : value })),
    requestKey,
    field,
  };
}

type Outcome = { result: unknown } | { held: HeldCall };

const clip = (text: string) => (text.length > 500 ? `${text.slice(0, 500)}…` : text);

export class GoogleMcpClient {
  constructor(
    private tokens: GoogleTokenProvider,
    private fetcher: Fetcher = boundFetch,
    private hold?: HoldCall,
  ) {}

  /** Calls one tool and returns its structured result, or its text when that is all there is. */
  async callTool(server: GoogleMcpServer, name: string, args: Json): Promise<unknown> {
    const outcome = await this.send(server, name, args, {}, this.hold !== undefined);
    if ("result" in outcome) return outcome.result;
    if (!this.hold) throw new GoogleApprovalRequiredError(GOOGLE_MCP_SERVERS[server].title);
    const { id, url } = await this.hold(outcome.held);
    throw new ApprovalPendingError(id, url);
  }

  /** Repeats a held call with the owner's own choice. Google may ask again rather than run it. */
  answer(call: HeldCall, choice: string): Promise<Outcome> {
    const { requestKey, field } = call.prompt;
    const reply = {
      ...(call.requestState !== undefined && { requestState: call.requestState }),
      inputResponses: { [requestKey]: { action: "accept", content: { [field]: choice } } },
    };
    return this.send(call.server, call.tool, call.args, reply, true);
  }

  private async send(server: GoogleMcpServer, name: string, args: Json, answers: Json, canAsk: boolean): Promise<Outcome> {
    const { url, title } = GOOGLE_MCP_SERVERS[server];
    const id = crypto.randomUUID();
    const body = JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: {
        name,
        arguments: args,
        ...answers,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientInfo": { name: "gateway-mcp", version: "1" },
          "io.modelcontextprotocol/clientCapabilities": canAsk ? { elicitation: { form: {} } } : {},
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
    if (result.resultType === "input_required") {
      const prompt = readPrompt(result);
      if (!prompt) throw new GoogleApprovalRequiredError(title);
      const requestState = typeof result.requestState === "string" ? result.requestState : undefined;
      return { held: { server, tool: name, args, prompt, ...(requestState !== undefined && { requestState }) } };
    }
    if (result.resultType !== undefined && result.resultType !== "complete") {
      throw new GoogleMcpError(`${title} did not complete the call. ${UNSURE}`);
    }
    const output = contentText(result);
    if (result.isError === true) throw new GoogleMcpError(`${title}: ${clip(output) || "the call failed without a reason"}`);
    return { result: result.structuredContent ?? parseJson(output) ?? { text: output } };
  }

  private async post(url: string, title: string, name: string, body: string) {
    const signal = AbortSignal.timeout(body.length > FILE_BODY_CHARS || name === "download_file_content" ? FILE_TIMEOUT_MS : TIMEOUT_MS);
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
        throw new GoogleMcpError(
          signal.aborted
            ? `${title} did not answer in time and may still be working on it. If this was a change, wait a minute and check whether it was made before trying again.`
            : `${title} could not be reached. ${UNSURE}`,
        );
      }
    };
    const token = await this.tokens.token();
    const first = await read(token);
    // A 401 is refused before the tool runs, so it is the one reply safe to replay.
    if (first.status !== 401 || !this.tokens.invalidate) return first;
    return read(await this.tokens.invalidate(token));
  }
}

export const UNSURE = "If this was a change, check whether it was made before trying again.";
