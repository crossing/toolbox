// Attachments for accounts reached through Google's MCP server, which lists
// them but cannot download them. It can forward a message whole, so the gateway
// has it forwarded to an address of its own:
//
//   gmail_get_attachment / a gmail: ref
//     → Google's `forward`, to ATTACHMENT_ADDRESS, with a one-time code
//     → Cloudflare Email Routing → email() (attachmentmail.ts)
//     → every attachment of the message staged in R2, noted on the request
//     → this side, which has been waiting, reads the one it was asked for
//
// The address never changes, so the owner can allow it once for good. The code
// is what ties a mail to a request: it is random, kept only as a hash, and
// works once. A second attachment of the same message, or a repeat within a
// week, is served from staging without another mail.

import type { Approvals } from "./approvals";
import type { StagedFile, StagingArea } from "./files/staging";
import { FileError, type SinkBody } from "./files/types";
import type { McpAttachment } from "./gmailmcp";
import { ApprovalPendingError, UNSURE } from "./googlemcp";
import type { MailFetchRow, MailFile } from "./vaultstore";

/** How long a tool call waits for the mail before saying to come back. */
const WAIT_MS = 25_000;
const POLL_MS = 1_000;
/** A mail not here after this long is taken for lost, and may be asked for again. */
const LOST_MS = 10 * 60 * 1000;
/** Shorter than staging's 7 days, so a file found here has time left to be read. */
const REUSE_MS = 6 * 24 * 60 * 60 * 1000;

const CODE = /gateway-copy-([0-9a-f]{32})(?![0-9a-f])/;

export function findCode(text: string): string | null {
  return CODE.exec(text)?.[1] ?? null;
}

export async function hashCode(code: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

type Maybe<T> = Promise<T> | T;

/** The vault methods this needs: UserVault's stub, or a VaultStore in tests. */
export interface MailFetchVault {
  beginMailFetch(row: Pick<MailFetchRow, "codeHash" | "account" | "messageId" | "sentAt">, lostBefore: number): Maybe<MailFetchRow | null>;
  getMailFetch(codeHash: string): Maybe<MailFetchRow | null>;
  holdMailFetch(codeHash: string, approvalId: string): unknown;
  dropMailFetch(codeHash: string): unknown;
}

export interface MailFetchDeps {
  vault: MailFetchVault;
  staging: StagingArea;
  approvals: Pick<Approvals, "get">;
  approvalsUrl: string;
  /** The account label, which is also the address the copy must come from. */
  account: string;
  /** ATTACHMENT_ADDRESS; unset on a gateway without the mail route. */
  address?: string;
  /** Told of every mail asked for: it is a send, though the owner's own address gets it. */
  sent?: (messageId: string) => Promise<void>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/** What this needs of Gmail; GmailMcp has it. */
export interface MailForwarder {
  attachments(messageId: string): Promise<McpAttachment[]>;
  forward(messageId: string, to: string, text: string): Promise<unknown>;
}

export class MailFetch {
  private now: () => number;
  private sleep: (ms: number) => Promise<void>;

  constructor(private deps: MailFetchDeps) {
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  async attachment(gmail: MailForwarder, messageId: string, attachmentId: string): Promise<StagedFile> {
    if (!this.deps.address) {
      throw new FileError(501, "attachments of this account can only be fetched by mail, and ATTACHMENT_ADDRESS is not set on this gateway");
    }
    const listed = await gmail.attachments(messageId);
    // Ids can change between reads of a message; a lone attachment is unambiguous.
    const wanted = listed.find((a) => a.attachmentId === attachmentId) ?? (listed.length === 1 ? listed[0] : undefined);
    if (!wanted) {
      throw new FileError(404, `message "${messageId}" has no attachment with that id; read the message again with gmail_get_message for current attachment ids`);
    }
    const files = await this.files(gmail, messageId, this.deps.address);
    // The copy lists the same files, but under no ids: match by name, and by
    // position among files of the same name.
    const index = listed.indexOf(wanted);
    const nth = listed.slice(0, index).filter((a) => a.filename === wanted.filename).length;
    const file = files.filter((f) => f.name === wanted.filename)[nth] ?? (files.length === listed.length ? files[index] : undefined);
    if (!file) throw new FileError(502, `Gmail forwarded the message without "${wanted.filename}"; open it in Gmail instead`);
    return this.deps.staging.stat(file.id);
  }

  open(id: string): Promise<{ file: StagedFile; body: SinkBody }> {
    return this.deps.staging.open(id);
  }

  private async files(gmail: MailForwarder, messageId: string, address: string): Promise<MailFile[]> {
    const { vault, approvals, approvalsUrl, account } = this.deps;
    // The second round follows the removal of a request that came to nothing.
    for (let round = 0; round < 2; round++) {
      const code = crypto.randomUUID().replace(/-/g, "");
      const codeHash = await hashCode(code);
      const earlier = await vault.beginMailFetch({ codeHash, account, messageId, sentAt: this.now() }, this.now() - LOST_MS);
      if (!earlier) {
        await this.send(gmail, messageId, address, code, codeHash);
        return this.arrival(codeHash);
      }
      if (earlier.files) {
        if ((earlier.finishedAt ?? 0) > this.now() - REUSE_MS) return earlier.files;
        await vault.dropMailFetch(earlier.codeHash);
        continue;
      }
      if (!earlier.approvalId || earlier.error) return this.arrival(earlier.codeHash);

      const approval = await approvals.get(earlier.approvalId);
      if (approval?.status === "waiting" || approval?.status === "deciding") throw new ApprovalPendingError(approval.id, approvalsUrl);
      if (approval?.status === "done" && (approval.decidedAt ?? 0) > this.now() - LOST_MS) return this.arrival(earlier.codeHash);
      await vault.dropMailFetch(earlier.codeHash);
      if (approval?.status === "refused") {
        throw new FileError(403, "the owner refused to have this message forwarded to the gateway, which is the only way to fetch its attachments. Do not retry unless they ask you to");
      }
    }
    throw new FileError(502, "the attachment could not be asked for; try again");
  }

  private async send(gmail: MailForwarder, messageId: string, address: string, code: string, codeHash: string): Promise<void> {
    try {
      await gmail.forward(messageId, address, `gateway-copy-${code}\n\nSent by the gateway to fetch this message's attachments. Safe to delete.`);
    } catch (err) {
      if (err instanceof ApprovalPendingError) await this.deps.vault.holdMailFetch(codeHash, err.approvalId);
      // When the outcome is unknown the mail may still come, so the request stands.
      else if (!(err instanceof Error && err.message.includes(UNSURE))) await this.deps.vault.dropMailFetch(codeHash);
      throw err;
    }
    await this.deps.sent?.(messageId).catch(() => {});
  }

  private async arrival(codeHash: string): Promise<MailFile[]> {
    const deadline = this.now() + WAIT_MS;
    for (;;) {
      const row = await this.deps.vault.getMailFetch(codeHash);
      if (!row) throw new FileError(502, "the request for this attachment was cancelled; try again");
      if (row.files) return row.files;
      if (row.error) {
        await this.deps.vault.dropMailFetch(codeHash);
        throw new FileError(502, row.error);
      }
      if (this.now() >= deadline) break;
      await this.sleep(POLL_MS);
    }
    throw new FileError(504, "Gmail has sent the attachment to the gateway, but it is not here yet. Ask for it again in a minute; it will not be sent twice.");
  }
}
