// Which way the gateway reaches a linked Google account: REST, or Google's MCP
// servers. An account linked through both OAuth clients can be switched on
// /manage, one service at a time, and switched back if something is missing.
// REST stays the default until then; from 2027-02-01 Google's terms rule it out.
//
// Pins and defaults belong to the "google" links, so a switch never changes
// which account a service uses. An account linked only through the MCP client
// is reached that way without a switch.

import { GOOGLE_ACCOUNT_SERVICE, GOOGLE_MCP_ACCOUNT_SERVICE } from "./accounts";
import { NoLinkedAccountError } from "./toolutil";

export type GoogleVia = "rest" | "mcp";

/** The services that can be switched, with a scope the MCP link must have for each. */
export const ROUTED_SERVICES: Record<string, { mcpScopes: string[] }> = {
  gmail: { mcpScopes: ["https://www.googleapis.com/auth/gmail.modify", "https://www.googleapis.com/auth/gmail.readonly"] },
  drive: { mcpScopes: ["https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/drive.readonly"] },
};

export function isRouted(service: string): boolean {
  return Object.hasOwn(ROUTED_SERVICES, service);
}

/** True when an MCP link was granted what `service` needs; one made before the service was added was not. */
export function mcpLinkCovers(service: string, scopes: string[]): boolean {
  return ROUTED_SERVICES[service]?.mcpScopes.some((scope) => scopes.includes(scope)) ?? false;
}

/** The vault setting that holds "mcp" for a switched account. */
export function routeKey(service: string, label: string): string {
  return `google.route:${service}:${label}`;
}

type Maybe<T> = Promise<T> | T;

/** The slice of the user's vault that decides which linked account a service uses. */
export interface AccountResolver {
  getAccountForService(accountService: string, service: string, label?: string): Maybe<{ label: string } | null>;
  getSetting(key: string): Maybe<string | null>;
}

export interface ResolvedAccount {
  via: GoogleVia;
  /** The namespace the link is stored under. */
  accountService: typeof GOOGLE_ACCOUNT_SERVICE | typeof GOOGLE_MCP_ACCOUNT_SERVICE;
  label: string;
}

/**
 * An account switched to MCP whose MCP link is gone is an error, not a reason to
 * fall back: the owner chose to stop using REST for it.
 */
export async function resolveGoogleAccount(vault: AccountResolver, service: string, account?: string): Promise<ResolvedAccount> {
  const rest = await vault.getAccountForService(GOOGLE_ACCOUNT_SERVICE, service, account);
  if (!isRouted(service)) {
    if (!rest) throw new NoLinkedAccountError(service, account);
    return { via: "rest", accountService: GOOGLE_ACCOUNT_SERVICE, label: rest.label };
  }
  if (rest && (await vault.getSetting(routeKey(service, rest.label))) !== "mcp") {
    return { via: "rest", accountService: GOOGLE_ACCOUNT_SERVICE, label: rest.label };
  }
  const label = rest?.label ?? account;
  const mcp = await vault.getAccountForService(GOOGLE_MCP_ACCOUNT_SERVICE, service, label);
  if (!mcp) throw new NoLinkedAccountError(service, label);
  return { via: "mcp", accountService: GOOGLE_MCP_ACCOUNT_SERVICE, label: mcp.label };
}
