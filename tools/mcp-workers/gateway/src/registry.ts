// The service registry: each entry contributes tools to the session catalog
// when the management page has it enabled. Catalog assembly happens once per
// MCP session (claude.ai re-reads the tool list per conversation); on top of
// that, every tool call re-resolves its client through the vault, so a
// service toggled off mid-conversation fails closed on the next call.
//
// Accounts: gmail and drive are separate catalog toggles but share one
// linked-account namespace ("google") — a single Google link covers both,
// because one upstream grant carries both services' scopes. Services on
// Google's MCP servers use "google-mcp" instead: the same person's account,
// but a grant to a different OAuth client, so it is linked separately. Gmail
// and Drive can go either way, account by account (googleroute.ts).

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { FREEAGENT_ACCOUNT_SERVICE, GOOGLE_ACCOUNT_SERVICE, GOOGLE_MCP_ACCOUNT_SERVICE } from "./accounts";
import { registerApprovalTools, type Approvals } from "./approvals";
import { registerCalendarReadTools, registerCalendarWriteTools } from "./calendar";
import { registerDriveReadTools, registerDriveWriteTools } from "./drive";
import type { DriveClient } from "./drivemcp";
import type { FileUrlMethod } from "./files/signed";
import { registerFileReadTools, registerFileWriteTools } from "./files/tools";
import type { StagingArea } from "./files/staging";
import type { TransitCache } from "./files/transit";
import { registerFreeagentReadTools, registerFreeagentWriteTools } from "./freeagent";
import type { FreeAgentClient } from "./freeagentapi";
import type { GmailClient } from "./gmailmcp";
import { registerGmailReadTools, registerGmailWriteTools } from "./gmail";
import { registerRelayTools } from "./relay";
import type { GoogleClient } from "./googleapi";
import type { GoogleMcpClient } from "./googlemcp";
import { registerSmsReadTools, registerSmsWriteTools } from "./sms";
import type { SmsInboxApi } from "./smsstore";
import { CALLER_ARG, CALLER_PARAM, callerFromContext, type CallerInfo } from "./caller";
import { asResult, READ_ONLY, WAITING_META } from "./toolutil";
import type { AccountInfo } from "./vault";
import { registerWhatsappReadTools, registerWhatsappWriteTools } from "./whatsapp";
import type { WhatsAppBridgeApi } from "@toolbox/mcp-shared";

export { FREEAGENT_ACCOUNT_SERVICE, GOOGLE_ACCOUNT_SERVICE, GOOGLE_MCP_ACCOUNT_SERVICE };

/** Accounts that carry Google scopes and a revocable Google grant, whichever client holds it. */
export function isGoogleAccount(service: string): boolean {
  return service === GOOGLE_ACCOUNT_SERVICE || service === GOOGLE_MCP_ACCOUNT_SERVICE;
}

// What tool handlers get: identity, grant tier, and live vault-backed
// resolvers. The client resolvers assert the service is still enabled, then
// resolve (account label | default) → an authenticated client.
export interface GatewayToolContext {
  email: string;
  canWrite: boolean;
  googleClient(service: string, account?: string): Promise<GoogleClient>;
  googleMcpClient(service: string, account?: string): Promise<GoogleMcpClient>;
  /** Gmail and Drive over whichever way the account is reached (googleroute.ts). */
  gmailClient(account?: string): Promise<GmailClient>;
  driveClient(account?: string): Promise<DriveClient>;
  freeagentClient(): Promise<FreeAgentClient>;
  whatsappBridge(): Promise<WhatsAppBridgeApi>;
  smsInbox(): Promise<SmsInboxApi>;
  // Dispatch lives in the Worker: the SMS Durable Object holds no credentials.
  sendSms(sendId: string, peer: string, body: string): Promise<{ ok: boolean; detail: string }>;
  listAccounts(): Promise<AccountInfo[]>;
  /** This user's staging area (files/staging.ts). */
  staging(): StagingArea;
  /** The linked account a file service resolves to, as staged files record it. */
  accountOrigin(service: "drive" | "gmail" | "freeagent", account?: string): Promise<string>;
  /** Where the old Drive `_Transit` folder's id is cached: the user's vault. */
  transitCache: TransitCache;
  /**
   * Issue an opaque /files/<token> URL as this user (files/signed.ts); 15
   * minutes. `account` null means the user's Drive account; either way the
   * grant stores the resolved label, so the URL keeps to that account. A
   * staged target involves no account.
   */
  signFileUrl(req: {
    account: string | null;
    method: FileUrlMethod;
    target: string;
    upload?: { name: string; mimeType: string };
    maxBytes: number;
  }): Promise<{ url: string; expiresAt: number }>;
  // Best-effort write audit into the vault; failures never fail a tool call.
  audit(tool: string, summary: string, status: "ok" | "error" | "waiting", caller?: CallerInfo): Promise<void>;
  /** Calls Google holds for the owner, and the page where they decide. */
  approvals: Approvals;
  approvalsUrl: string;
}

// Audit summaries keep the arg shape without dumping full content (drafts,
// file bodies) into the log. Attachment bytes are replaced during
// serialization rather than truncated after it: a base64 field is both
// useless in a log — 200 characters of an attachment tells you nothing — and
// large enough that stringifying it just to throw it away is worth avoiding.
export function summarizeArgs(args: unknown): string {
  let text: string;
  try {
    text =
      JSON.stringify(args, (key, value) =>
        key === "base64" && typeof value === "string"
          ? `<${Math.floor((value.length * 3) / 4)} bytes>`
          : (value as unknown),
      ) ?? "{}";
  } catch {
    text = "{}";
  }
  return text.length > 200 ? text.slice(0, 200) + "…" : text;
}

type AnyToolHandler = (args: Record<string, unknown>, extra: unknown) => Promise<{ isError?: boolean; _meta?: Record<string, unknown> }>;
type AnyToolConfig = {
  annotations?: { readOnlyHint?: boolean };
  inputSchema?: { safeExtend?(shape: Record<string, z.ZodType>): AnyToolConfig["inputSchema"] };
};

// Wraps registerTool so every non-read tool call lands in the audit log
// (including confirm-refusals and upstream failures, as status "error"),
// together with who made it (caller.ts). Each write tool also gains a
// required `caller` argument: the schema is where a server can insist, so a
// call without it fails validation and the model retries with it. The
// argument is taken off before the tool's own handler sees its arguments.
// Service modules occasionally register a read tool alongside their writes
// (gmail_list_filters); the readOnlyHint annotation keeps those out.
export function auditedServer(server: McpServer, ctx: GatewayToolContext): McpServer {
  const registerTool = (name: string, config: AnyToolConfig, handler: AnyToolHandler) => {
    const readOnly = config.annotations?.readOnlyHint === true;
    const wrapped: AnyToolHandler = readOnly
      ? handler
      : async (args, extra) => {
          const { [CALLER_ARG]: declared, ...rest } = args ?? {};
          const result = await handler(rest, extra);
          try {
            await ctx.audit(
              name,
              summarizeArgs(rest),
              result?.isError ? "error" : result?._meta?.[WAITING_META] ? "waiting" : "ok",
              callerFromContext(extra, declared),
            );
          } catch {
            // audit is best-effort
          }
          return result;
        };
    const schema = config.inputSchema;
    const withCaller =
      readOnly || typeof schema?.safeExtend !== "function"
        ? config
        : { ...config, inputSchema: schema.safeExtend({ [CALLER_ARG]: CALLER_PARAM }) };
    return (server.registerTool as unknown as (n: string, c: AnyToolConfig, h: AnyToolHandler) => unknown)(
      name,
      withCaller,
      wrapped,
    );
  };
  return { registerTool } as unknown as McpServer;
}

export interface ServiceDef {
  id: string;
  title: string;
  description: string;
  defaultEnabled: boolean;
  /**
   * The linked-account namespace this service draws on, when it has one.
   * Gmail and Drive both name "google" — one link, two services — which is
   * exactly why each of them can be pinned to a different account.
   */
  accountService?: string;
  registerRead(server: McpServer, ctx: GatewayToolContext): void;
  registerWrite?(server: McpServer, ctx: GatewayToolContext): void;
}

const gmailService: ServiceDef = {
  id: "gmail",
  title: "Gmail",
  description:
    "Search, read, labels, filters, and drafts that can reply in-thread, be amended or deleted, and carry attachments — including Drive files relayed server-side onto a new or existing draft. No send tool exists; deletes are confirm-gated.",
  defaultEnabled: true,
  accountService: GOOGLE_ACCOUNT_SERVICE,
  registerRead(server, ctx) {
    registerGmailReadTools(server, (account) => ctx.gmailClient(account));
  },
  registerWrite(server, ctx) {
    // The Drive resolver is for gmail_create_draft's server-side attachment
    // relay. It asserts Drive's own enablement when called, so a gateway with
    // Drive switched off still drafts — it just cannot attach from Drive.
    registerGmailWriteTools(
      auditedServer(server, ctx),
      (account) => ctx.gmailClient(account),
      (account) => ctx.driveClient(account),
    );
  },
};

const driveService: ServiceDef = {
  id: "drive",
  title: "Google Drive",
  description: "Search, metadata, content reads; create/update files. Deletion is trash-only and confirm-gated.",
  defaultEnabled: true,
  accountService: GOOGLE_ACCOUNT_SERVICE,
  registerRead(server, ctx) {
    registerDriveReadTools(server, (account) => ctx.driveClient(account));
  },
  registerWrite(server, ctx) {
    const audited = auditedServer(server, ctx);
    registerDriveWriteTools(audited, (account) => ctx.driveClient(account));
    // Cross-account transfer lands here because its output is a Drive file.
    // Each resolver still asserts its own service is enabled, so with Gmail or
    // WhatsApp switched off the relay fails closed rather than half-working.
    registerRelayTools(audited, {
      gmail: (account) => ctx.gmailClient(account),
      drive: (account) => ctx.driveClient(account),
      whatsapp: () => ctx.whatsappBridge(),
      staging: () => ctx.staging(),
      origin: (service, account) => ctx.accountOrigin(service, account),
    });
  },
};

// Off until the MCP client exists and an account is linked through it.
const calendarService: ServiceDef = {
  id: "calendar",
  title: "Google Calendar",
  description:
    "List, search and read events; create, change, answer and delete them, through Google's own MCP server. Deletes are confirm-gated, and what Google wants approved by hand waits on the approvals page.",
  defaultEnabled: false,
  accountService: GOOGLE_MCP_ACCOUNT_SERVICE,
  registerRead(server, ctx) {
    registerCalendarReadTools(server, (account) => ctx.googleMcpClient("calendar", account));
  },
  registerWrite(server, ctx) {
    registerCalendarWriteTools(auditedServer(server, ctx), (account) => ctx.googleMcpClient("calendar", account));
  },
};

const freeagentService: ServiceDef = {
  id: "freeagent",
  title: "FreeAgent",
  description:
    "Accounting reads (bank accounts/transactions, bills, expenses, contacts, attachments, reports; paged, newest first) and writes (bill/explanation/expense create, approve; explanation and attachment deletes confirm-gated).",
  defaultEnabled: true,
  accountService: FREEAGENT_ACCOUNT_SERVICE,
  registerRead(server, ctx) {
    registerFreeagentReadTools(server, () => ctx.freeagentClient());
  },
  registerWrite(server, ctx) {
    registerFreeagentWriteTools(auditedServer(server, ctx), () => ctx.freeagentClient());
  },
};

// Off until a device is paired on /manage/whatsapp: an unpaired bridge would
// otherwise add a dozen tools to the live catalog that can only answer "not
// paired yet".
const whatsappService: ServiceDef = {
  id: "whatsapp",
  title: "WhatsApp",
  description:
    "Chats, messages, contacts and media from the cloud bridge (a second linked device); file sends are confirm-gated, and a Drive file can be sent without its bytes crossing the conversation.",
  defaultEnabled: false,
  registerRead(server, ctx) {
    registerWhatsappReadTools(server, () => ctx.whatsappBridge());
  },
  registerWrite(server, ctx) {
    // The Drive resolver is for whatsapp_send_drive_file's server-side relay,
    // the outbound twin of drive_save_whatsapp_media. It asserts Drive's own
    // enablement when called, so with Drive switched off the other sends
    // keep working and only that tool fails closed.
    registerWhatsappWriteTools(
      auditedServer(server, ctx),
      () => ctx.whatsappBridge(),
      (account) => ctx.driveClient(account),
    );
  },
};

// Off until there is something to read: the hook has to be wired up at AAISP
// and a message has to arrive before these tools can answer anything but
// "nothing stored yet". The write tool sends for real and is marked
// destructive; every attempt is logged at /manage/sms.
const smsService: ServiceDef = {
  id: "sms",
  title: "SMS",
  description:
    "Text messages on the AAISP number: list, thread, hook health, and sending. Sends cost money and are irreversible. Bodies are untrusted external content.",
  defaultEnabled: false,
  registerRead(server, ctx) {
    registerSmsReadTools(server, () => ctx.smsInbox());
  },
  registerWrite(server, ctx) {
    registerSmsWriteTools(auditedServer(server, ctx), () => ctx.smsInbox(), ctx.email, ctx.sendSms);
  },
};

// Moves files between the other services by ref. It owns no account and no
// upstream of its own: every resolver it calls asserts the underlying
// service's toggle, so with Gmail off a gmail: ref fails closed here too. On
// by default, with its own staging area (files/staging.ts).
const filesService: ServiceDef = {
  id: "files",
  title: "Files",
  description:
    "Move files between Drive, Gmail, WhatsApp and FreeAgent by ref, server-side (file_transfer), and hand sandboxes signed 15-minute curl URLs to upload or download. Uploads wait in _Transit, the gateway's own staging area, and are deleted for good after 7 days unless filed.",
  defaultEnabled: true,
  registerRead(server, ctx) {
    registerFileReadTools(server, ctx);
  },
  registerWrite(server, ctx) {
    registerFileWriteTools(auditedServer(server, ctx), ctx);
  },
};

export const SERVICES: ServiceDef[] = [
  gmailService,
  driveService,
  calendarService,
  freeagentService,
  whatsappService,
  smsService,
  filesService,
];

export function defaultServiceToggles(): Record<string, boolean> {
  return Object.fromEntries(SERVICES.map((svc) => [svc.id, svc.defaultEnabled]));
}

// Tools that exist in every session regardless of toggles.
export function registerGatewayTools(server: McpServer, ctx: GatewayToolContext): void {
  registerApprovalTools(server, () => ctx.approvals, ctx.approvalsUrl);

  server.registerTool(
    "gateway_ping",
    {
      description: "Health check: confirms the gateway session is alive and shows the signed-in identity.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => asResult({ ok: true, email: ctx.email, writeToolsGranted: ctx.canWrite }),
  );

  server.registerTool(
    "gateway_list_accounts",
    {
      description:
        "List the accounts linked to this gateway (service, label, default flag). Multi-account tools take an `account` parameter matching a label here.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        return asResult({ accounts: await ctx.listAccounts() });
      } catch {
        return {
          content: [{ type: "text" as const, text: "could not read linked accounts from the vault" }],
          isError: true,
        };
      }
    },
  );
}
