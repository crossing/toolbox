// Google MCP clients resolved for a user outside a tool call's own context,
// under the same rules: the service must be on and the account still linked.

import { vaultFor, type Env } from "./env";
import { GoogleMcpClient } from "./googlemcp";
import { GOOGLE_MCP_ACCOUNT_SERVICE, SERVICES } from "./registry";
import { vaultTokenSource } from "./tokencache";
import { NoLinkedAccountError, ServiceDisabledError } from "./toolutil";

export async function googleMcpClientForUser(
  env: Env,
  email: string,
  service: string,
  account: string,
): Promise<GoogleMcpClient> {
  const vault = vaultFor(env, email);
  const def = SERVICES.find((svc) => svc.id === service);
  if (!(await vault.isServiceEnabled(service, def?.defaultEnabled ?? false))) throw new ServiceDisabledError(service);
  const acct = await vault.getAccountForService(GOOGLE_MCP_ACCOUNT_SERVICE, service, account);
  if (!acct) throw new NoLinkedAccountError(service, account);
  return new GoogleMcpClient(vaultTokenSource(vault, GOOGLE_MCP_ACCOUNT_SERVICE, acct.label));
}
