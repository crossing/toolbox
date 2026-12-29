// Fakes for the file-layer tests: Google's Drive server over a few files, which
// records every call, and a FileContext wired to it. Ids are obviously fake;
// nothing here touches a network.

import { expect } from "vitest";
import { DriveMcp } from "../src/drivemcp";
import type { FileContext } from "../src/files/sources";
import { StagingArea } from "../src/files/staging";
import type { GmailMcp } from "../src/gmailmcp";
import { GoogleMcpError } from "../src/googlemcp";
import { VaultStore } from "../src/vaultstore";
import { fakeBucket } from "./r2fake";
import { makeFakeSql } from "./sqlfake";

export type Args = Record<string, unknown>;

/** The argument list Google's server published on 2026-12-26; the fake refuses anything else. */
const GOOGLE_TOOLS: Record<string, { required: string[]; properties: string[] }> = {
  copy_file: { required: ["fileId"], properties: ["fileId","parentId","pregeneratedId","title"] },
  create_file: { required: ["title"], properties: ["addAppProperties","base64Content","content","contentMimeType","disableConversionToGoogleType","inheritedPermissionsDisabled","mimeType","parentId","pregeneratedId","textContent","title"] },
  download_file_content: { required: ["fileId"], properties: ["exportMimeType","fileId","revisionId"] },
  get_file_metadata: { required: ["fileId"], properties: ["excludeContentSnippets","fileId","includeExternalityState","includeRichMetadata","snippetVerbosity"] },
  search_files: { required: [], properties: ["excludeContentSnippets","includeExternalityState","includeRichMetadata","orderBy","pageSize","pageToken","query","snippetVerbosity"] },
  trash_file: { required: ["fileId"], properties: ["fileId"] },
  update_file: { required: ["fileId"], properties: ["description","downloadRestriction","etag","fileId","folderColorRgb","inheritedPermissionsDisabled","parentId","readOnly","readOnlyReason","removeAppProperties","starred","title","upsertAppProperties","writersCanShare"] },
  upload_file_revision: { required: ["fileId"], properties: ["base64Content","contentMimeType","etag","fileId","textContent"] },
};


export interface Stored {
  id: string;
  title: string;
  mimeType: string;
  parentId?: string;
  content?: string;
  /** What the server says the size is, when not the content's. */
  size?: number;
}

/** Google's Drive server over a few files; `override` answers a tool its own way (throw to fail it). */
export function driveServer(files: Stored[] = [], override: Record<string, (args: Args) => unknown> = {}) {
  const calls: { name: string; args: Args }[] = [];
  const store = new Map(files.map((file) => [file.id, file]));
  const show = (file: Stored) => ({
    id: file.id,
    title: file.title,
    mimeType: file.mimeType,
    parentId: file.parentId ?? "FAKE-parent",
    owner: "owner@example.test",
    viewUrl: `https://drive.example.test/${file.id}`,
    ...((file.size ?? file.content?.length) !== undefined && { fileSize: String(file.size ?? file.content!.length) }),
  });
  const find = (id: unknown) => {
    const file = store.get(String(id));
    if (!file) throw new GoogleMcpError("Google Drive: File not found.");
    return file;
  };
  const tools: Record<string, (args: Args) => unknown> = {
    get_file_metadata: (args) => show(find(args.fileId)),
    download_file_content: (args) => {
      const file = find(args.fileId);
      return { id: file.id, title: file.title, mimeType: file.mimeType, content: btoa(file.content ?? "exported") };
    },
    search_files: () => ({ files: [...store.values()].map(show) }),
    create_file: (args) => {
      const content = args.textContent ?? (args.base64Content === undefined ? undefined : atob(String(args.base64Content)));
      const file: Stored = {
        id: "FAKE-new",
        title: String(args.title),
        mimeType: String(args.contentMimeType),
        ...(args.parentId !== undefined && { parentId: String(args.parentId) }),
        ...(content !== undefined && { content: String(content) }),
      };
      store.set(file.id, file);
      return show(file);
    },
    copy_file: (args) => show({ ...find(args.fileId), id: "FAKE-copy", title: String(args.title), parentId: String(args.parentId) }),
    update_file: (args) => show({ ...find(args.fileId), ...(args.title !== undefined && { title: String(args.title) }) }),
    upload_file_revision: (args) => ({ id: args.fileId }),
    trash_file: () => ({ text: "" }),
    ...override,
  };
  const drive = new DriveMcp({
    async callTool(service: string, name: string, args: Args) {
      expect(service).toBe("drive");
      const known = GOOGLE_TOOLS[name];
      if (!known) throw new Error(`Google has no tool ${name}`);
      expect(known.properties).toEqual(expect.arrayContaining(Object.keys(args)));
      expect(Object.keys(args)).toEqual(expect.arrayContaining(known.required));
      calls.push({ name, args });
      return tools[name]!(args);
    },
  } as never);
  return { drive, calls, names: () => calls.map((call) => call.name) };
}

export function fakeVault() {
  const sql = makeFakeSql();
  return new VaultStore(sql);
}

export function fakeContext(parts: {
  drive?: DriveMcp;
  /** Per-account Drive clients, keyed by label ("" for the default). */
  drives?: Record<string, DriveMcp>;
  gmail?: GmailMcp;
  whatsapp?: unknown;
  freeagent?: unknown;
  staging?: StagingArea;
  origin?: FileContext["origin"];
}): FileContext & { driveAccounts: (string | undefined)[] } {
  const driveAccounts: (string | undefined)[] = [];
  const staging = parts.staging ?? new StagingArea(fakeBucket().bucket, "owner@example.test");
  return {
    driveAccounts,
    async drive(account?: string) {
      driveAccounts.push(account);
      const c = parts.drives?.[account ?? ""] ?? parts.drive;
      if (!c) throw new Error(`no fake drive for ${account ?? "default"}`);
      return c;
    },
    async gmail() {
      if (!parts.gmail) throw new Error("no fake gmail");
      return parts.gmail;
    },
    async whatsapp() {
      return parts.whatsapp as never;
    },
    async freeagent() {
      return parts.freeagent as never;
    },
    staging: () => staging,
    origin: parts.origin ?? (async (service, account) => `google:${account ?? `default-${service}`}`),
  };
}

export const bytes = (text: string) => new TextEncoder().encode(text);
export const text = (b: Uint8Array) => new TextDecoder().decode(b);
