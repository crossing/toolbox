// The vault's tables and the rules for reading them, with no Durable Object
// around them. `UserVault` is the DO shell; everything that decides *which*
// account a tool call resolves to lives here, where a test can reach it.

import type { CallerInfo } from "./caller";

/** The slice of SqlStorage this module uses; node:sqlite satisfies it in tests. */
export interface SqlLike {
  exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, unknown>[] };
}

export interface AccountInfo {
  service: string;
  label: string;
  scopes: string[];
  enabled: boolean;
  isDefault: boolean;
}

export interface CatalogConfig {
  services: Record<string, boolean>;
  accounts: AccountInfo[];
  /** Catalog service id → the linked-account label it is pinned to. */
  serviceAccounts: Record<string, string>;
}

export interface AuditEntry {
  ts: number;
  tool: string;
  summary: string;
  status: string;
  /** Who made the call (caller.ts); absent on rows written before it was recorded. */
  caller?: CallerInfo;
}

/** `deciding` is held only while the gateway passes a decision to Google. */
export type ApprovalStatus = "waiting" | "deciding" | "done" | "refused" | "failed" | "expired";

/** One attachment of a fetched mail, in staging. */
export interface MailFile {
  id: string;
  name: string;
}

/** The gateway's copy of a file it put on a draft. */
export interface KeptFile {
  id: string;
  name: string;
  mimeType: string;
  size: number;
}

/** What a draft has, as of the gateway's last change to it (draftfiles.ts). */
export interface DraftFilesRow {
  account: string;
  draftId: string;
  /** The draft's message id after that change; Gmail gives a new one on every edit. */
  messageId: string;
  files: KeptFile[];
  updatedAt: number;
}

/** A message forwarded to the gateway for its attachments (mailfetch.ts). */
export interface MailFetchRow {
  /** SHA-256 of the one-time code the mail carries. */
  codeHash: string;
  account: string;
  messageId: string;
  sentAt: number;
  /** Set when Google held the forward for the owner. */
  approvalId?: string;
  /** Set once, when the mail has arrived. */
  files?: MailFile[];
  finishedAt?: number;
  /** Why the mail that arrived was refused. */
  error?: string;
}

/** A call waiting for the owner (approvals.ts). What it would do is in the ciphertext. */
export interface ApprovalRow {
  id: string;
  /** Catalog service id. */
  service: string;
  /** Linked-account label it would run as. */
  account: string;
  tool: string;
  status: ApprovalStatus;
  createdAt: number;
  expiresAt: number;
  decidedAt?: number;
  ciphertext: string;
}

export const VAULT_SCHEMA = `
CREATE TABLE IF NOT EXISTS services (
  service TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS accounts (
  service TEXT NOT NULL,
  label TEXT NOT NULL,
  ciphertext TEXT NOT NULL,
  scopes TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  is_default INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (service, label)
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  tool TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL,
  caller TEXT
);
-- Which linked account a *catalog service* uses, as opposed to which one its
-- account namespace defaults to. Gmail and Drive share the "google-mcp"
-- namespace but not the same mailbox: one link can be the mail account while
-- another is the Drive account. A row here overrides accounts.is_default for
-- that one service; no row means "whatever the namespace defaults to".
CREATE TABLE IF NOT EXISTS service_accounts (
  service TEXT PRIMARY KEY,
  account_service TEXT NOT NULL,
  label TEXT NOT NULL
);
-- Small per-user values the gateway sets once and reads again.
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Messages forwarded to the gateway for their attachments (mailfetch.ts).
CREATE TABLE IF NOT EXISTS mail_fetches (
  code_hash TEXT PRIMARY KEY,
  account TEXT NOT NULL,
  message_id TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  approval_id TEXT,
  files TEXT,
  finished_at INTEGER,
  error TEXT,
  UNIQUE (account, message_id)
);
CREATE TABLE IF NOT EXISTS draft_files (
  account TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  files TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (account, draft_id)
);
-- Calls Google holds until the owner approves them (approvals.ts).
CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY,
  service TEXT NOT NULL,
  account TEXT NOT NULL,
  tool TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  ciphertext TEXT NOT NULL
);
`;

export class VaultStore {
  constructor(private sql: SqlLike) {
    this.sql.exec(VAULT_SCHEMA);
    // Round 1 (PR #37) kept signed-URL PUT claims in each user's vault; grants
    // now live in their own shards (files/http.ts grantStoreFor), so the old
    // table is dead. Dropping it is idempotent and costs one no-op statement
    // per vault start; delete this line once every vault has started once.
    this.sql.exec("DROP TABLE IF EXISTS file_url_claims");
    // Vaults created before the audit log recorded callers lack the column;
    // CREATE TABLE IF NOT EXISTS leaves their table as it was.
    try {
      this.sql.exec("ALTER TABLE audit ADD COLUMN caller TEXT");
    } catch {
      // already there
    }
    this.moveGoogleServices();
  }

  /**
   * Gmail and Drive once ran on the REST client's links. Once per vault, carry
   * over which account each of them used, pinned or by default, so that the
   * change of client does not also change the mailbox.
   */
  private moveGoogleServices(): void {
    const done = "google.mcp-only";
    if (this.getSetting(done)) return;
    this.sql.exec(
      `INSERT INTO service_accounts (service, account_service, label)
         SELECT services.id, 'google', accounts.label
         FROM accounts, (SELECT 'gmail' AS id UNION SELECT 'drive') AS services
         WHERE accounts.service = 'google' AND accounts.is_default = 1
       ON CONFLICT(service) DO NOTHING`,
    );
    this.sql.exec("UPDATE service_accounts SET account_service = 'google-mcp' WHERE service IN ('gmail', 'drive')");
    this.sql.exec("DELETE FROM settings WHERE key LIKE 'google.route:%' OR key = 'files.transit:'");
    this.setSetting(done, "1");
  }

  // Explicit toggles override the code-side defaults; unknown services in
  // the table (e.g. after a module is removed) are ignored by the caller.
  getCatalogConfig(defaults: Record<string, boolean>): CatalogConfig {
    const services = { ...defaults };
    for (const row of this.sql.exec("SELECT service, enabled FROM services").toArray()) {
      services[row.service as string] = row.enabled === 1;
    }
    return { services, accounts: this.listAccounts(), serviceAccounts: this.getServiceAccounts() };
  }

  isServiceEnabled(service: string, fallback: boolean): boolean {
    const rows = this.sql.exec("SELECT enabled FROM services WHERE service = ?", service).toArray();
    if (rows.length === 0) return fallback;
    return rows[0]!.enabled === 1;
  }

  setServiceEnabled(service: string, enabled: boolean): void {
    this.sql.exec(
      "INSERT INTO services (service, enabled) VALUES (?, ?) ON CONFLICT(service) DO UPDATE SET enabled = excluded.enabled",
      service,
      enabled ? 1 : 0,
    );
  }

  getServiceAccounts(): Record<string, string> {
    return Object.fromEntries(
      this.sql
        .exec("SELECT service, label FROM service_accounts")
        .toArray()
        .map((row) => [row.service as string, row.label as string]),
    );
  }

  /** Pin one catalog service to one linked account; an empty label clears it. */
  setServiceAccount(service: string, accountService: string, label: string): void {
    if (label === "") {
      this.sql.exec("DELETE FROM service_accounts WHERE service = ?", service);
      return;
    }
    this.sql.exec(
      `INSERT INTO service_accounts (service, account_service, label) VALUES (?, ?, ?)
       ON CONFLICT(service) DO UPDATE SET account_service = excluded.account_service, label = excluded.label`,
      service,
      accountService,
      label,
    );
  }

  listAccounts(): AccountInfo[] {
    return this.sql
      .exec("SELECT service, label, scopes, enabled, is_default FROM accounts ORDER BY service, label")
      .toArray()
      .map((row) => ({
        service: row.service as string,
        label: row.label as string,
        scopes: (row.scopes as string).split(" ").filter((s) => s.length > 0),
        enabled: row.enabled === 1,
        isDefault: row.is_default === 1,
      }));
  }

  // Linking flow (G1) stores ciphertext here; first account of a service
  // becomes its default.
  putAccount(service: string, label: string, ciphertext: string, scopes: string[]): void {
    const existingDefault = this.sql
      .exec("SELECT COUNT(*) AS n FROM accounts WHERE service = ? AND is_default = 1", service)
      .toArray();
    this.sql.exec(
      `INSERT INTO accounts (service, label, ciphertext, scopes, enabled, is_default, created_at)
       VALUES (?, ?, ?, ?, 1, ?, ?)
       ON CONFLICT(service, label) DO UPDATE SET ciphertext = excluded.ciphertext, scopes = excluded.scopes`,
      service,
      label,
      ciphertext,
      scopes.join(" "),
      ((existingDefault[0]?.n as number) ?? 0) > 0 ? 0 : 1,
      Date.now(),
    );
  }

  // Returns the labelled account, or the service default when label is
  // omitted. Null when nothing matches. The label comes back so callers can
  // cache per resolved account even when they asked for "the default".
  getAccount(service: string, label?: string): { label: string; ciphertext: string } | null {
    const rows = label
      ? this.sql
          .exec(
            "SELECT label, ciphertext FROM accounts WHERE service = ? AND label = ? AND enabled = 1",
            service,
            label,
          )
          .toArray()
      : this.sql
          .exec(
            "SELECT label, ciphertext FROM accounts WHERE service = ? AND is_default = 1 AND enabled = 1",
            service,
          )
          .toArray();
    if (rows.length === 0) return null;
    return { label: rows[0]!.label as string, ciphertext: rows[0]!.ciphertext as string };
  }

  // What a tool call actually resolves through. Three tiers, most specific
  // first: an explicit `account` argument, then the service's own pin, then
  // the namespace default. A pin whose account has since been unlinked falls
  // through to the default rather than failing — the tool keeps working, and
  // the management page shows the pin is gone.
  getAccountForService(
    accountService: string,
    service: string,
    label?: string,
  ): { label: string; ciphertext: string } | null {
    if (label) return this.getAccount(accountService, label);
    const pinned = this.sql
      .exec(
        "SELECT label FROM service_accounts WHERE service = ? AND account_service = ?",
        service,
        accountService,
      )
      .toArray();
    if (pinned.length > 0) {
      const account = this.getAccount(accountService, pinned[0]!.label as string);
      if (account) return account;
    }
    return this.getAccount(accountService);
  }

  /**
   * Compare-and-swap write-back for the token cache: replaces the ciphertext
   * only if it is still `expected`, so a relink that landed while a refresh
   * was in flight is never overwritten with the older link's tokens.
   */
  replaceAccountCiphertext(service: string, label: string, expected: string, next: string): boolean {
    const rows = this.sql
      .exec(
        "UPDATE accounts SET ciphertext = ? WHERE service = ? AND label = ? AND ciphertext = ? RETURNING label",
        next,
        service,
        label,
        expected,
      )
      .toArray();
    return rows.length > 0;
  }

  setDefaultAccount(service: string, label: string): void {
    this.sql.exec("UPDATE accounts SET is_default = 0 WHERE service = ?", service);
    this.sql.exec("UPDATE accounts SET is_default = 1 WHERE service = ? AND label = ?", service, label);
  }

  deleteAccount(service: string, label: string): void {
    const wasDefault = this.sql
      .exec("SELECT is_default FROM accounts WHERE service = ? AND label = ?", service, label)
      .toArray();
    this.sql.exec("DELETE FROM accounts WHERE service = ? AND label = ?", service, label);
    this.sql.exec("DELETE FROM service_accounts WHERE account_service = ? AND label = ?", service, label);
    // Only Google's MCP servers ask for approvals, so only that link has any.
    // Its fetched attachments go too; manage.ts deletes the files themselves.
    if (service === "google-mcp") {
      this.sql.exec("DELETE FROM approvals WHERE account = ?", label);
      this.sql.exec("DELETE FROM mail_fetches WHERE account = ?", label);
      this.sql.exec("DELETE FROM draft_files WHERE account = ?", label);
    }
    // Unlinking the default promotes the oldest remaining account so the
    // no-account-parameter path keeps working.
    if (wasDefault.length > 0 && wasDefault[0]!.is_default === 1) {
      this.sql.exec(
        `UPDATE accounts SET is_default = 1 WHERE service = ? AND label =
           (SELECT label FROM accounts WHERE service = ? ORDER BY created_at, label LIMIT 1)`,
        service,
        service,
      );
    }
  }

  getSetting(key: string): string | null {
    const rows = this.sql.exec("SELECT value FROM settings WHERE key = ?", key).toArray();
    return rows.length === 0 ? null : (rows[0]!.value as string);
  }

  /** An empty value clears the key. */
  setSetting(key: string, value: string): void {
    if (value === "") {
      this.sql.exec("DELETE FROM settings WHERE key = ?", key);
      return;
    }
    this.sql.exec(
      "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  /** Also clears out requests that ended or lapsed over a week ago. */
  putApproval(row: ApprovalRow): void {
    this.sql.exec("DELETE FROM approvals WHERE expires_at < ?", row.createdAt - 7 * 24 * 60 * 60 * 1000);
    this.sql.exec(
      `INSERT INTO approvals (id, service, account, tool, status, created_at, expires_at, ciphertext)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.service,
      row.account,
      row.tool,
      row.status,
      row.createdAt,
      row.expiresAt,
      row.ciphertext,
    );
  }

  getApproval(id: string): ApprovalRow | null {
    const rows = this.sql.exec("SELECT * FROM approvals WHERE id = ?", id).toArray();
    return rows.length === 0 ? null : toApproval(rows[0]!);
  }

  /** Newest first, with everything still waiting ahead of the rest. */
  listApprovals(limit: number): ApprovalRow[] {
    return this.sql
      .exec("SELECT * FROM approvals ORDER BY status = 'waiting' DESC, created_at DESC LIMIT ?", limit)
      .toArray()
      .map(toApproval);
  }

  countWaitingApprovals(now: number): number {
    const rows = this.sql
      .exec("SELECT COUNT(*) AS n FROM approvals WHERE status = 'waiting' AND expires_at > ?", now)
      .toArray();
    return rows[0]!.n as number;
  }

  /** The right to act on a decision: true for exactly one caller, never after expiry. */
  claimApproval(id: string, now: number): boolean {
    const rows = this.sql
      .exec(
        `UPDATE approvals SET status = 'deciding', decided_at = ?
         WHERE id = ? AND status = 'waiting' AND expires_at > ? RETURNING id`,
        now,
        id,
        now,
      )
      .toArray();
    return rows.length > 0;
  }

  finishApproval(id: string, status: ApprovalStatus, ciphertext: string): void {
    this.sql.exec("UPDATE approvals SET status = ?, ciphertext = ? WHERE id = ? AND status = 'deciding'", status, ciphertext, id);
  }

  /**
   * Opens a request for a message's attachments, unless one stands: then that
   * one is returned and nothing changes. A request sent before `lostBefore`
   * that neither arrived nor waits for the owner is replaced.
   */
  beginMailFetch(row: Pick<MailFetchRow, "codeHash" | "account" | "messageId" | "sentAt">, lostBefore: number): MailFetchRow | null {
    // The latest a file can still be staged: held for 7 days, then kept for 7.
    this.sql.exec("DELETE FROM mail_fetches WHERE sent_at < ?", row.sentAt - 15 * 24 * 60 * 60 * 1000);
    this.sql.exec(
      `DELETE FROM mail_fetches WHERE account = ? AND message_id = ? AND sent_at < ?
       AND approval_id IS NULL AND files IS NULL AND error IS NULL`,
      row.account,
      row.messageId,
      lostBefore,
    );
    const standing = this.sql
      .exec("SELECT * FROM mail_fetches WHERE account = ? AND message_id = ?", row.account, row.messageId)
      .toArray();
    if (standing.length > 0) return toMailFetch(standing[0]!);
    this.sql.exec(
      "INSERT INTO mail_fetches (code_hash, account, message_id, sent_at) VALUES (?, ?, ?, ?)",
      row.codeHash,
      row.account,
      row.messageId,
      row.sentAt,
    );
    return null;
  }

  getMailFetch(codeHash: string): MailFetchRow | null {
    const rows = this.sql.exec("SELECT * FROM mail_fetches WHERE code_hash = ?", codeHash).toArray();
    return rows.length === 0 ? null : toMailFetch(rows[0]!);
  }

  holdMailFetch(codeHash: string, approvalId: string): void {
    this.sql.exec("UPDATE mail_fetches SET approval_id = ? WHERE code_hash = ?", approvalId, codeHash);
  }

  /** Records what arrived: true for the first mail only, and never for a request that is gone. */
  finishMailFetch(codeHash: string, files: MailFile[], now: number): boolean {
    const rows = this.sql
      .exec(
        "UPDATE mail_fetches SET files = ?, finished_at = ? WHERE code_hash = ? AND files IS NULL AND error IS NULL RETURNING code_hash",
        JSON.stringify(files),
        now,
        codeHash,
      )
      .toArray();
    return rows.length > 0;
  }

  failMailFetch(codeHash: string, error: string): void {
    this.sql.exec("UPDATE mail_fetches SET error = ? WHERE code_hash = ? AND files IS NULL", error, codeHash);
  }

  dropMailFetch(codeHash: string): void {
    this.sql.exec("DELETE FROM mail_fetches WHERE code_hash = ?", codeHash);
  }

  getDraftFiles(account: string, draftId: string): DraftFilesRow | null {
    const rows = this.sql.exec("SELECT * FROM draft_files WHERE account = ? AND draft_id = ?", account, draftId).toArray();
    return rows.length === 0 ? null : toDraftFiles(rows[0]!);
  }

  listDraftFiles(): DraftFilesRow[] {
    return this.sql.exec("SELECT * FROM draft_files ORDER BY updated_at").toArray().map(toDraftFiles);
  }

  putDraftFiles(row: DraftFilesRow): void {
    this.sql.exec(
      "INSERT OR REPLACE INTO draft_files (account, draft_id, message_id, files, updated_at) VALUES (?, ?, ?, ?, ?)",
      row.account,
      row.draftId,
      row.messageId,
      JSON.stringify(row.files),
      row.updatedAt,
    );
  }

  deleteDraftFiles(account: string, draftId: string): void {
    this.sql.exec("DELETE FROM draft_files WHERE account = ? AND draft_id = ?", account, draftId);
  }

  appendAudit(entry: AuditEntry): void {
    this.sql.exec(
      "INSERT INTO audit (ts, tool, summary, status, caller) VALUES (?, ?, ?, ?, ?)",
      entry.ts,
      entry.tool,
      entry.summary,
      entry.status,
      entry.caller ? JSON.stringify(entry.caller) : null,
    );
  }

  listAudit(limit: number): AuditEntry[] {
    return this.sql
      .exec("SELECT ts, tool, summary, status, caller FROM audit ORDER BY id DESC LIMIT ?", limit)
      .toArray()
      .map((row) => ({
        ts: row.ts as number,
        tool: row.tool as string,
        summary: row.summary as string,
        status: row.status as string,
        ...(typeof row.caller === "string" ? { caller: parseCaller(row.caller) } : {}),
      }));
  }
}

function toDraftFiles(row: Record<string, unknown>): DraftFilesRow {
  return {
    account: row.account as string,
    draftId: row.draft_id as string,
    messageId: row.message_id as string,
    files: JSON.parse(row.files as string) as KeptFile[],
    updatedAt: row.updated_at as number,
  };
}

function toMailFetch(row: Record<string, unknown>): MailFetchRow {
  return {
    codeHash: row.code_hash as string,
    account: row.account as string,
    messageId: row.message_id as string,
    sentAt: row.sent_at as number,
    ...(typeof row.approval_id === "string" && { approvalId: row.approval_id }),
    ...(typeof row.files === "string" && { files: JSON.parse(row.files) as MailFile[] }),
    ...(typeof row.finished_at === "number" && { finishedAt: row.finished_at }),
    ...(typeof row.error === "string" && { error: row.error }),
  };
}

function toApproval(row: Record<string, unknown>): ApprovalRow {
  return {
    id: row.id as string,
    service: row.service as string,
    account: row.account as string,
    tool: row.tool as string,
    status: row.status as ApprovalStatus,
    createdAt: row.created_at as number,
    expiresAt: row.expires_at as number,
    ...(typeof row.decided_at === "number" && { decidedAt: row.decided_at }),
    ciphertext: row.ciphertext as string,
  };
}

function parseCaller(text: string): CallerInfo {
  try {
    return JSON.parse(text) as CallerInfo;
  } catch {
    return {};
  }
}
