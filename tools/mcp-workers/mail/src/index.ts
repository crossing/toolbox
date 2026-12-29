// The gateway's own mailbox. Google's MCP server cannot download attachments,
// so the gateway forwards the message to ATTACHMENT_ADDRESS; this Worker keeps
// that mail in the bucket, and the gateway collects it.
//
// The address is no secret, so a mail is kept only when:
//   - From is one of ATTACHMENT_SENDERS, the owner's own addresses;
//   - it has a valid DKIM signature by the domain of that From address;
//   - it carries a request's one-time code, which says what it is for.
// Everything else is rejected without saying why. A mail that has a code but
// fails the sender check leaves a note of the reason for the gateway.

import PostalMime, { type Email } from "postal-mime";
import { findCode, hashCode, mailKey, REFUSED } from "@toolbox/mcp-shared/src/mailbox";

export interface Env {
  TRANSIT_BUCKET: Pick<R2Bucket, "put">;
  ATTACHMENT_ADDRESS: string;
  /** Comma-separated. Unset, nothing is accepted. A secret, as this repo is public. */
  ATTACHMENT_SENDERS?: string;
}

const AUTHSERV_ID = "mx.cloudflare.net";

/**
 * The domains whose DKIM signature Cloudflare found valid. Only the first
 * Authentication-Results header is Cloudflare's: a sender can put any number of
 * their own below it, under any name. Comments and quoted strings can hold text
 * the sender chose, so they go before anything is read.
 */
export function signedBy(headers: Email["headers"]): string[] {
  const first = headers.find((header) => header.key === "authentication-results");
  if (!first) return [];
  let value = first.value.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  for (let before = ""; before !== value; ) {
    before = value;
    value = value.replace(/\((?:[^()\\]|\\.)*\)/g, " ");
  }
  if (/["()]/.test(value.replace(/""/g, ""))) return [];
  const [server, ...results] = value.split(";").map((part) => part.trim().toLowerCase());
  if (server?.split(/\s+/)[0] !== AUTHSERV_ID) return [];
  return results
    .filter((result) => /^dkim\s*=\s*pass(\s|$)/.test(result))
    .flatMap((result) => {
      const domains = [...result.matchAll(/\sheader\.d\s*=\s*([a-z0-9.-]+)(?=\s|$)/g)].map((match) => match[1]!);
      return domains.length === 1 ? domains : [];
    });
}

/** The one From address, or null when there is none or more than one. */
function senderOf(mail: Email): string | null {
  if (mail.headers.filter((header) => header.key === "from").length !== 1) return null;
  return mail.from?.address?.toLowerCase() ?? null;
}

export async function receive(message: Pick<ForwardableEmailMessage, "to" | "raw" | "setReject">, env: Env): Promise<void> {
  const reject = (why: string) => {
    console.log(`mail rejected: ${why}`);
    message.setReject("not accepted");
  };
  if (message.to.trim().toLowerCase() !== env.ATTACHMENT_ADDRESS.toLowerCase()) return reject("another address");

  const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
  let mail: Email;
  try {
    mail = await PostalMime.parse(raw, { rfc822Attachments: true, forceRfc822Attachments: true });
  } catch {
    return reject("unreadable");
  }
  // The gateway's text comes first, so a code quoted from an older copy loses.
  const code = findCode(mail.text ?? "") ?? findCode(mail.html ?? "");
  if (!code) return reject("no code");
  const key = mailKey(await hashCode(code));
  const refuse = async (why: string) => {
    await env.TRANSIT_BUCKET.put(key, new Uint8Array(), { customMetadata: { [REFUSED]: why } });
    reject(why);
  };

  const sender = senderOf(mail);
  const senders = (env.ATTACHMENT_SENDERS ?? "").split(",").map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  if (!sender || !senders.includes(sender)) return refuse("its From address is not in the mail Worker's ATTACHMENT_SENDERS");
  const domain = sender.slice(sender.lastIndexOf("@") + 1);
  const signers = signedBy(mail.headers);
  if (!signers.includes(domain)) {
    return refuse(`it has no valid signature by ${domain} (${signers.length ? `signed by ${signers.join(", ").slice(0, 200)}` : "not signed"})`);
  }
  await env.TRANSIT_BUCKET.put(key, raw);
  console.log("mail kept");
}

export default {
  email: (message: ForwardableEmailMessage, env: Env) => receive(message, env),
} satisfies ExportedHandler<Env>;
