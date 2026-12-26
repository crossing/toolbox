import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";

import type { UserVault } from "./vault";

export interface Env {
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER: OAuthHelpers;
  USER_VAULT: DurableObjectNamespace<UserVault>;
  // The WhatsApp bridge Durable Object lives in its own Worker script so that
  // gateway deploys never evict a live WhatsApp session; cross-script stubs
  // are untyped, and gateway/src/whatsapp.ts casts to the shared contract.
  WHATSAPP_BRIDGE: DurableObjectNamespace;
  // The SMS store, by contrast, lives in this script: it holds no session and
  // no socket, so a deploy evicting it costs nothing.
  SMS_INBOX: DurableObjectNamespace;
  TRANSIT_BUCKET: R2Bucket; // the staging area (files/staging.ts)
  // Secrets (op-cf-secrets):
  GWS_CLIENT_ID: string; // the Google web client named "gws-mcp", after a retired worker
  GWS_CLIENT_SECRET: string;
  // The Google client registered as driving an AI agent, for Google's MCP
  // servers. Optional: without it /manage does not offer the link, and the
  // services that need it report no linked account.
  GOOGLE_MCP_CLIENT_ID?: string;
  GOOGLE_MCP_CLIENT_SECRET?: string;
  // Where Gmail attachments are mailed for accounts reached through Google's MCP
  // server (mailfetch.ts); Email Routing sends its mail to this Worker. Kept
  // out of the repo, like the addresses besides the account's own that such
  // mail may come from (comma-separated). Without the first, those
  // attachments cannot be fetched and the tools say so.
  ATTACHMENT_ADDRESS?: string;
  ATTACHMENT_SENDERS?: string;
  ALLOWED_EMAILS: string; // comma-separated Google account emails
  FREEAGENT_CLIENT_ID: string; // the FreeAgent app named "freeagent-mcp", after a retired worker
  FREEAGENT_CLIENT_SECRET: string;
  ALLOWED_COMPANY: string; // FreeAgent company subdomain of the owner
  VAULT_KEY: string; // base64 32-byte AES-GCM key for vault ciphertext
  COOKIE_SECRET: string; // HMAC key for manage sessions and OAuth state
  // AAISP does not authenticate its inbound POST, so the hook path *is* the
  // credential: 32 random characters, typed once into their control page.
  SMS_HOOK_SECRET: string;
  SMS_OWN_NUMBERS: string; // comma-separated; a delivery to anything else is refused
  // HMAC key for opaque /files/<token> URLs (files/signed.ts). Its own secret,
  // not COOKIE_SECRET, so a session cookie can never pass as a file URL.
  FILES_URL_KEY: string;
  // Sending credentials. Absent until phase 4 is provisioned, so both are
  // optional: a gateway with no way to send should stage requests and say so
  // plainly, not fail to boot.
  AAISP_SMS_USERNAME?: string; // the number in full international format
  AAISP_SMS_PASSWORD?: string; // the outgoing password; the control pages never show it
  PUBLIC_ORIGIN?: string; // wrangler var, not a secret: this Worker's own origin
}

// One vault per identity; the DO id is derived from the normalized email.
export function vaultFor(env: Env, email: string) {
  return env.USER_VAULT.get(env.USER_VAULT.idFromName(email.trim().toLowerCase()));
}
