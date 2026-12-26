// The receiving end of mailfetch.ts: Cloudflare Email Routing hands every mail
// for ATTACHMENT_ADDRESS to the Worker's email() handler.
//
// Anyone can write to an address, so a mail counts only when all of this holds:
//   - it carries the one-time code of a request that is still open;
//   - Cloudflare found that DMARC passes, which ties the From address to its domain;
//   - From is the account that was asked, or one of ATTACHMENT_SENDERS (an
//     account may send as another address).
// Nothing in it is ever shown to a model or followed: its files are staged, and
// the rest is dropped. Mail that fails is rejected without saying why.

import PostalMime, { type Email } from "postal-mime";
import { vaultFor, type Env } from "./env";
import { stagingFor } from "./files/http";
import { FileError } from "./files/types";
import { accountOrigin, newStagedId, type StagingArea } from "./files/staging";
import { findCode, hashCode } from "./mailfetch";
import { GOOGLE_MCP_ACCOUNT_SERVICE } from "./accounts";
import type { MailFetchRow, MailFile } from "./vaultstore";

const AUTHSERV_ID = "mx.cloudflare.net";
/** A held forward can be approved for 7 days, and its mail needs a moment more. */
const OPEN_MS = 7.5 * 24 * 60 * 60 * 1000;

export type IncomingMail = Pick<ForwardableEmailMessage, "to" | "raw" | "setReject">;

const addresses = (list: string | undefined) =>
  (list ?? "")
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== "");

/**
 * Whether Cloudflare's own Authentication-Results say DMARC passed. Only the
 * first such header is Cloudflare's: a sender can put any number of their own
 * below it, under any name. Comments and quoted strings can hold text the
 * sender chose, so they go before anything is read.
 */
export function dmarcPassed(headers: Email["headers"]): boolean {
  const first = headers.find((header) => header.key === "authentication-results");
  if (!first) return false;
  let value = first.value.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  for (let before = ""; before !== value; ) {
    before = value;
    value = value.replace(/\((?:[^()\\]|\\.)*\)/g, " ");
  }
  if (/["()]/.test(value.replace(/""/g, ""))) return false;
  const [server, ...results] = value.split(";").map((part) => part.trim().toLowerCase());
  if (server?.split(/\s+/)[0] !== AUTHSERV_ID) return false;
  const dmarc = results.filter((result) => /^dmarc\s*=/.test(result));
  return dmarc.length === 1 && /^dmarc\s*=\s*pass(\s|$)/.test(dmarc[0]!);
}

/** The one From address, or null when there is none or more than one. */
function senderOf(mail: Email): string | null {
  if (mail.headers.filter((header) => header.key === "from").length !== 1) return null;
  return mail.from?.address?.toLowerCase() ?? null;
}

async function stageAll(mail: Email, staging: StagingArea, origin: string): Promise<MailFile[]> {
  const files: MailFile[] = [];
  try {
    for (const attachment of mail.attachments) {
      const { content } = attachment;
      const bytes = typeof content === "string" ? new TextEncoder().encode(content) : new Uint8Array(content);
      const name = attachment.filename || "attachment";
      const id = newStagedId();
      await staging.put(id, { name, mimeType: attachment.mimeType, size: bytes.byteLength }, bytes, origin);
      files.push({ id, name });
    }
  } catch (err) {
    await discard(files, staging);
    throw err;
  }
  return files;
}

async function discard(files: MailFile[], staging: StagingArea): Promise<void> {
  await Promise.all(files.map((file) => staging.delete(file.id).catch(() => {})));
}

/** Which of the gateway's users is waiting for this code, and their request. */
async function findRequest(env: Env, codeHash: string, now: number): Promise<{ user: string; request: MailFetchRow } | null> {
  for (const user of addresses(env.ALLOWED_EMAILS)) {
    const request = await vaultFor(env, user).getMailFetch(codeHash);
    if (request && !request.files && !request.error && request.sentAt > now - OPEN_MS) return { user, request };
  }
  return null;
}

export async function receiveAttachmentMail(message: IncomingMail, env: Env, now: () => number = Date.now): Promise<void> {
  const reject = (why: string) => {
    console.log(`attachment mail rejected: ${why}`);
    message.setReject("not accepted");
  };
  const address = env.ATTACHMENT_ADDRESS?.trim().toLowerCase();
  if (!address || message.to.trim().toLowerCase() !== address) return reject("not the attachment address");

  let mail: Email;
  try {
    // An attached message stays a file, rather than its files joining this one's.
    mail = await PostalMime.parse(message.raw, { rfc822Attachments: true, forceRfc822Attachments: true });
  } catch {
    return reject("unreadable");
  }
  // The gateway's text comes first, so a code quoted from an older copy loses.
  const code = findCode(mail.text ?? "") ?? findCode(mail.html ?? "");
  const codeHash = code && (await hashCode(code));
  const found = codeHash && (await findRequest(env, codeHash, now()));
  if (!found) return reject("no request is open for it");

  const { user, request } = found;
  const vault = vaultFor(env, user);
  const refuse = async (why: string, problem: string) => {
    await vault.failMailFetch(request.codeHash, problem);
    reject(why);
  };
  if (!dmarcPassed(mail.headers)) {
    return refuse("DMARC", "The mail with this attachment arrived, but failed the sender check (DMARC), so it was refused.");
  }
  const sender = senderOf(mail);
  if (!sender || ![request.account.toLowerCase(), ...addresses(env.ATTACHMENT_SENDERS)].includes(sender)) {
    return refuse(
      "sender",
      "The mail with this attachment came from an address the gateway does not expect for this account, so it was refused. " +
        "If the account sends as another address, the owner can add it to ATTACHMENT_SENDERS.",
    );
  }

  const staging = stagingFor(env, user, now);
  let files: MailFile[];
  try {
    files = await stageAll(mail, staging, accountOrigin(GOOGLE_MCP_ACCOUNT_SERVICE, request.account));
  } catch (err) {
    // Any other failure is thrown, so it shows in the Worker's logs; the agent
    // is told the mail has not arrived, and asks for a new one after a while.
    if (!(err instanceof FileError) || err.status >= 500) throw err;
    return refuse("a file", `An attachment of this message could not be kept: ${err.message}.`);
  }
  // A second copy of the mail, or an account unlinked meanwhile, leaves nothing behind.
  if (!(await vault.finishMailFetch(request.codeHash, files, now()))) await discard(files, staging);
}
