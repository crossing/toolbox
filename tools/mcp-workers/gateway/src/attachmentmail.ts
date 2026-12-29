// The collecting end of mailfetch.ts. The mail Worker (../../mail) has checked
// who sent a mail before leaving it in the bucket, and files it under the hash
// of its request's code. Nothing in it is ever shown to a model or followed:
// its files are staged, and the rest is deleted.

import { mailKey, REFUSED } from "@toolbox/mcp-shared/src/mailbox";
import PostalMime, { type Email } from "postal-mime";
import { GOOGLE_MCP_ACCOUNT_SERVICE } from "./accounts";
import { accountOrigin, newStagedId, type StagingArea, type StagingBucket } from "./files/staging";
import { FileError } from "./files/types";
import type { MailFile } from "./vaultstore";

type Maybe<T> = Promise<T> | T;

export interface CollectDeps {
  bucket: Pick<StagingBucket, "get" | "delete">;
  staging: StagingArea;
  vault: {
    finishMailFetch(codeHash: string, files: MailFile[], now: number): Maybe<boolean>;
    failMailFetch(codeHash: string, error: string): unknown;
  };
  /** The account whose message this is, so unlinking it deletes the files. */
  account: string;
  now: () => number;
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

/** Records on the request what its mail brought, if the mail is here. */
export async function collectMail(codeHash: string, { bucket, staging, vault, account, now }: CollectDeps): Promise<void> {
  const key = mailKey(codeHash);
  const object = await bucket.get(key);
  if (!object) return;

  const refused = object.customMetadata?.[REFUSED];
  if (refused !== undefined) {
    await object.body.cancel();
    await vault.failMailFetch(codeHash, `The mail with this attachment arrived, but was refused: ${refused}. The owner has to fix this; do not retry.`);
  } else {
    // An attached message stays a file, rather than its files joining this one's.
    const mail = await PostalMime.parse(object.body, { rfc822Attachments: true, forceRfc822Attachments: true });
    try {
      const files = await stageAll(mail, staging, accountOrigin(GOOGLE_MCP_ACCOUNT_SERVICE, account));
      // Another call collected it first, or the account was unlinked meanwhile.
      if (!(await vault.finishMailFetch(codeHash, files, now()))) await discard(files, staging);
    } catch (err) {
      // Anything else leaves the mail where it is, for the next call.
      if (!(err instanceof FileError) || err.status >= 500) throw err;
      await vault.failMailFetch(codeHash, `An attachment of this message could not be kept: ${err.message}.`);
    }
  }
  await bucket.delete(key);
}
