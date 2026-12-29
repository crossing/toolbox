// The gateway's own copies of the files on the drafts it wrote.
//
// Google's MCP server drops a draft's attachments on any change to it, and will
// neither list, download nor forward them. So the gateway keeps copies, in
// R2, and gives the whole set again with each change.
//
//   - The copies live as long as the draft: a daily sweep deletes them once
//     Gmail no longer has it (sent or deleted). Unlinking the account does too.
//   - A record is trusted only while the draft's message id is the one it was
//     made for. Gmail gives a draft a new one on every edit, so the files of a
//     draft edited elsewhere are copied afresh before it is changed.

import type { StagingArea } from "./files/staging";
import { accountOrigin, newStagedId } from "./files/staging";
import { FileError, readAll } from "./files/types";
import { GOOGLE_MCP_ACCOUNT_SERVICE } from "./accounts";
import { base64ByteLength, base64UrlToBytes, bytesToBase64, type OutgoingAttachment } from "./mime";
import type { DraftFilesRow, KeptFile } from "./vaultstore";

type Maybe<T> = Promise<T> | T;

/** The vault methods this needs: UserVault's stub, or a VaultStore in tests. */
export interface DraftFilesVault {
  getDraftFiles(account: string, draftId: string): Maybe<DraftFilesRow | null>;
  listDraftFiles(): Maybe<DraftFilesRow[]>;
  putDraftFiles(row: DraftFilesRow): unknown;
  deleteDraftFiles(account: string, draftId: string): unknown;
}

/** An attachment on its way to a draft; `keptId` when its copy is already here. */
export type DraftAttachment = OutgoingAttachment & { keptId?: string };

export class DraftFiles {
  constructor(
    private vault: DraftFilesVault,
    private area: StagingArea,
    private account: string,
    private now: () => number = Date.now,
  ) {}

  async find(draftId: string): Promise<DraftFilesRow | null> {
    return this.vault.getDraftFiles(this.account, draftId);
  }

  async list(): Promise<DraftFilesRow[]> {
    return (await this.vault.listDraftFiles()).filter((row) => row.account === this.account);
  }

  async load(files: KeptFile[]): Promise<DraftAttachment[]> {
    const loaded: DraftAttachment[] = [];
    for (const { id, name, mimeType } of files) {
      try {
        const { body } = await this.area.open(id);
        loaded.push({ filename: name, mimeType, base64: bytesToBase64(await readAll(body, "googleMcp", `"${name}"`)), keptId: id });
      } catch (err) {
        if (!(err instanceof FileError) || err.status !== 404) throw err;
        throw new FileError(
          409,
          `the gateway's copy of "${name}" is gone, and Google would drop it from the draft on any change. Nothing was changed. ` +
            "Give the draft's whole list with attachment_refs, or make the change in Gmail.",
        );
      }
    }
    return loaded;
  }

  /**
   * Records what a draft now has. False when that failed: the draft is then
   * unknown here, which is safe, as a change to it is refused.
   */
  async save(draftId: string, messageId: string, attachments: DraftAttachment[]): Promise<boolean> {
    const added: string[] = [];
    try {
      const before = await this.find(draftId);
      const files: KeptFile[] = [];
      for (const { filename: name, mimeType, base64, keptId } of attachments) {
        const size = base64ByteLength(base64);
        let id = keptId;
        if (!id) {
          id = newStagedId();
          added.push(id);
          await this.area.put(id, { name, mimeType, size }, base64UrlToBytes(base64), accountOrigin(GOOGLE_MCP_ACCOUNT_SERVICE, this.account));
        }
        files.push({ id, name, mimeType, size });
      }
      if (files.length === 0) await this.vault.deleteDraftFiles(this.account, draftId);
      else await this.vault.putDraftFiles({ account: this.account, draftId, messageId, files, updatedAt: this.now() });
      const used = new Set(files.map((file) => file.id));
      // What is missed here, the sweep finds.
      await this.discard((before?.files ?? []).map((file) => file.id).filter((id) => !used.has(id)));
      return true;
    } catch (err) {
      console.error("a draft's files could not be kept", err instanceof FileError ? err.message : "");
      await this.discard(added);
      return false;
    }
  }

  /** The gateway changed something else about the draft: its record moves to the new message id, if it was still good. */
  async follow(draftId: string, from: string, to: string): Promise<void> {
    const row = await this.find(draftId);
    if (row && row.messageId === from) await this.vault.putDraftFiles({ ...row, messageId: to, updatedAt: this.now() });
  }

  async forget(row: DraftFilesRow): Promise<void> {
    await this.vault.deleteDraftFiles(row.account, row.draftId);
    await this.discard(row.files.map((file) => file.id));
  }

  private async discard(ids: string[]): Promise<void> {
    await Promise.all(ids.map((id) => this.area.delete(id).catch(() => {})));
  }
}

const ORPHAN_MS = 24 * 60 * 60 * 1000;

/**
 * One user's daily clean-up: forgets drafts Gmail no longer has, then deletes
 * copies no record names. `exists` must throw, not answer false, when Gmail
 * could not be asked: only a clear "no such draft" may cost anyone a file.
 */
export async function sweepDraftFiles(deps: {
  vault: DraftFilesVault;
  area: StagingArea;
  exists: (account: string, draftId: string) => Promise<boolean>;
  now?: number;
}): Promise<{ forgotten: number; orphans: number; unsure: number }> {
  const { vault, area, exists, now = Date.now() } = deps;
  const done = { forgotten: 0, orphans: 0, unsure: 0 };
  for (const row of await vault.listDraftFiles()) {
    try {
      if (await exists(row.account, row.draftId)) continue;
      await new DraftFiles(vault, area, row.account).forget(row);
      done.forgotten++;
    } catch {
      done.unsure++;
    }
  }
  // Files first, records second: a file kept in between is then in the records.
  const old = await area.idsBefore(now - ORPHAN_MS);
  const named = new Set((await vault.listDraftFiles()).flatMap((row) => row.files.map((file) => file.id)));
  for (const id of old) {
    if (named.has(id)) continue;
    await area.delete(id);
    done.orphans++;
  }
  return done;
}
