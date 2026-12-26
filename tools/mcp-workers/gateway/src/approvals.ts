// Calls Google will not run until the account's owner approves them.
//
// googlemcp.ts sends such a call here instead of failing it. The exact request
// is kept, encrypted, in the owner's vault; the agent gets an id and the
// address of /manage/approvals. The owner decides there, the gateway repeats
// the call with that decision, and the agent collects the outcome with
// gateway_approval_result.
//
// A prompt is only ever answered on that page, behind the owner's own sign-in.
// It is not passed on to the calling MCP client, although the protocol allows
// it: Google's guide makes the prompt a safeguard only when the client is a
// host the model cannot drive, and the gateway has no way to tell which of its
// clients are. So no tool, and no MCP reply, can approve anything.

import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { decryptJson, encryptJson, importVaultKey } from "./crypto";
import { GoogleMcpError, UNSURE, type GoogleMcpClient, type HeldCall } from "./googlemcp";
import { READ_ONLY, run } from "./toolutil";
import type { ApprovalRow, ApprovalStatus } from "./vaultstore";

/** Google drops an unanswered prompt after this long. */
export const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A Durable Object row holds 2 MB; this leaves room for the other columns. */
const MAX_STORED = 1_800_000;
/** A decision still running after this long was cut off, so its outcome is unknown. */
const DECIDING_MS = 2 * 60 * 1000;

const CUT_OFF = `The gateway was interrupted while passing on the decision. ${UNSURE}`;

/** The vault methods this needs: UserVault's stub, or a VaultStore in tests. */
export interface ApprovalVault {
  putApproval(row: ApprovalRow): unknown;
  getApproval(id: string): ApprovalRow | null | Promise<ApprovalRow | null>;
  listApprovals(limit: number): ApprovalRow[] | Promise<ApprovalRow[]>;
  claimApproval(id: string, now: number): boolean | Promise<boolean>;
  finishApproval(id: string, status: ApprovalStatus, ciphertext: string): unknown;
}

/** What a row's ciphertext holds. */
interface Sealed {
  call: HeldCall;
  result?: unknown;
  /** Why it did not run, written for the model and the owner. */
  problem?: string;
}

export interface Approval extends Omit<ApprovalRow, "ciphertext">, Sealed {}

export class Approvals {
  constructor(
    private vault: ApprovalVault,
    private vaultKey: string,
    private now: () => number = Date.now,
  ) {}

  /** Keeps a call for the owner to decide on; returns its id. */
  async hold(service: string, account: string, call: HeldCall): Promise<string> {
    const id = crypto.randomUUID();
    const createdAt = this.now();
    const ciphertext = await this.seal({ call });
    if (ciphertext.length > MAX_STORED) {
      throw new GoogleMcpError("This needs the account owner's approval, but it is too large for the gateway to keep until then. Nothing was changed.");
    }
    await this.vault.putApproval({
      id,
      service,
      account,
      tool: call.tool,
      status: "waiting",
      createdAt,
      expiresAt: createdAt + APPROVAL_TTL_MS,
      ciphertext,
    });
    return id;
  }

  async get(id: string): Promise<Approval | null> {
    const row = await this.vault.getApproval(id);
    return row && this.open(row);
  }

  /** Newest first. A row that no longer decrypts is left out. */
  async list(limit = 50): Promise<Approval[]> {
    const rows = await this.vault.listApprovals(limit);
    const opened = await Promise.all(rows.map((row) => this.open(row).catch(() => null)));
    return opened.filter((approval) => approval !== null);
  }

  /**
   * Passes the owner's choice to Google. `client` is asked for only once the
   * choice is known to be valid and this caller has won the right to act on it,
   * so two clicks cannot run a call twice.
   */
  async decide(id: string, choice: string, client: (approval: Approval) => Promise<GoogleMcpClient>): Promise<Approval> {
    const approval = await this.get(id);
    if (!approval || approval.status !== "waiting") throw new GoogleMcpError("That request is no longer waiting for a decision.");
    const { call } = approval;
    if (!call.prompt.options.some((option) => option.value === choice)) {
      throw new GoogleMcpError("Google does not offer that choice for this request.");
    }
    if (!(await this.vault.claimApproval(id, this.now()))) {
      throw new GoogleMcpError("That request is no longer waiting for a decision.");
    }
    const refused = isRefusal(choice);
    const finish = async (status: ApprovalStatus, sealed: Sealed): Promise<Approval> => {
      let ciphertext = await this.seal(sealed);
      if (ciphertext.length > MAX_STORED) {
        // The call ran; only its answer cannot be kept.
        sealed = { call: { ...call, args: {} }, result: { note: "The action was completed, but its result is too large to keep." } };
        ciphertext = await this.seal(sealed);
      }
      await this.vault.finishApproval(id, status, ciphertext);
      return { ...approval, ...sealed, status };
    };

    let outcome: Awaited<ReturnType<GoogleMcpClient["answer"]>>;
    try {
      outcome = await (await client(approval)).answer(call, choice);
    } catch (err) {
      // Google answers a refusal with a tool error, and whatever else goes
      // wrong, a refused call has not run.
      if (refused) return finish("refused", { call });
      return finish("failed", { call, problem: err instanceof Error ? err.message : `The call failed. ${UNSURE}` });
    }
    // Google asked again, for instance because the prompt had gone stale.
    if ("held" in outcome) return refused ? finish("refused", { call }) : finish("waiting", { call: outcome.held });
    if (refused) return finish("failed", { call, problem: `Google did not confirm the refusal. ${UNSURE}` });
    return finish("done", { call, result: outcome.result });
  }

  private async open(row: ApprovalRow): Promise<Approval> {
    const { ciphertext, ...rest } = row;
    const sealed = await decryptJson<Sealed>(await importVaultKey(this.vaultKey), ciphertext);
    if (rest.status === "waiting" && rest.expiresAt <= this.now()) rest.status = "expired";
    if (rest.status === "deciding" && (rest.decidedAt ?? 0) + DECIDING_MS <= this.now()) {
      return { ...rest, ...sealed, status: "failed", problem: CUT_OFF };
    }
    return { ...rest, ...sealed };
  }

  private async seal(value: Sealed): Promise<string> {
    return encryptJson(await importVaultKey(this.vaultKey), value);
  }
}

export const isRefusal = (choice: string) => choice.startsWith("DENY");

/** What the agent is told while and after the owner decides. */
function report(approval: Approval, url: string): Record<string, unknown> {
  const { id, status, tool } = approval;
  const base = { approval_id: id, status, google_tool: tool };
  switch (status) {
    case "waiting":
    case "deciding":
      return { ...base, url, expires_at: new Date(approval.expiresAt).toISOString(), note: "The owner has not decided yet." };
    case "done":
      return { ...base, result: approval.result };
    case "refused":
      return { ...base, note: "The owner refused. Nothing was changed. Do not retry it or try another way unless they ask you to." };
    case "expired":
      return { ...base, note: "Nobody decided within 7 days. Nothing was changed. Ask the owner before trying again." };
    case "failed":
      return { ...base, note: approval.problem };
  }
}

/** Registered beside the services, so an outcome can be read whatever is switched on. */
export function registerApprovalTools(server: McpServer, approvals: () => Approvals, url: string): void {
  server.registerTool(
    "gateway_approval_result",
    {
      description:
        "Check a call that answered `waiting_for_approval`: whether the account owner approved it on the gateway's " +
        "approvals page, and its result if so. Only the owner can approve, on that page. Check when they say they have " +
        "decided; do not poll.",
      inputSchema: z.object({ approval_id: z.string().min(1) }),
      annotations: READ_ONLY,
    },
    async ({ approval_id }) =>
      run(async () => {
        const approval = await approvals().get(approval_id);
        if (!approval) throw new GoogleMcpError("No such approval request. Decided and expired requests are deleted after 7 days.");
        return report(approval, url);
      }),
  );
}
