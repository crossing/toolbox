# mcp-workers: infrastructure inventory and teardown

Everything the hosted-MCP stack created outside this repo, so it can be
audited, rotated, or deleted without archaeology. Design lives in
[plans/mcp-gateway.md](plans/mcp-gateway.md); operational state in
[plans/mcp-workers-handoff.md](plans/mcp-workers-handoff.md). This file
answers one question: **what exists, and what do I delete to make it all
go away?**

Written 2026-08-22. Several resources here were created by hand through web
consoles — those are the ones a teardown forgets, so they are called out
explicitly below.

**This repo is public.** Account identifiers (Cloudflare account/zone IDs,
Google project, the FreeAgent company subdomain, email addresses, OAuth
client IDs) are deliberately absent. Every entry says *where* to look the
value up instead: a 1Password reference, a console, or a command. The
private rollout notes hold the specifics.

## Not part of this stack

The Cloudflare account also hosts `fathom-learning` and
`fathom-learning-mcp` (with `fathom.xing.works` / `fathom-mcp.xing.works`).
They pre-date this work and are unrelated — **do not delete them** while
tearing down mcp-workers.

## Cloudflare

Account and zone IDs: `npx wrangler whoami`, or the dashboard URL. All
commands below need `CLOUDFLARE_API_TOKEN` (see *Credentials*).

### Workers (3)

| Worker | Custom domain | Purpose | Retire when |
|---|---|---|---|
| `gateway-mcp` | `mcp.xing.works` | The gateway — the only connector claude.ai needs | Tearing down the whole stack |
| `gateway-mail` | none; mail for `attachments@mail.xing.works` | Receives the mails the gateway forwards to itself for their attachments | Tearing down the whole stack. Remove its Email Routing rule and the `mail` subdomain too |
| `whatsapp-bridge` | none, by design | Hosts the WhatsApp bridge Durable Object; reached only over the gateway's cross-script binding | Tearing down the whole stack, or abandoning G4 |

`whatsapp-bridge` the Worker is unrelated to the former `tools/whatsapp-bridge`,
the local Go bridge it mirrored until that was retired on 2026-09-16. Deleting
the Worker destroys the only WhatsApp session and its stored messages. Delete
the Worker before or after the gateway — the gateway simply reports the bridge
as unreachable in the meantime.

Deleting a Worker also deletes its Durable Object namespaces and their
SQLite contents, and detaches its custom domain. It does **not** delete KV
namespaces or the upstream OAuth apps.

```
npx wrangler delete -c tools/mcp-workers/<worker>/wrangler.jsonc --name <worker>
```

### KV namespaces (1)

`gateway-mcp-oauth` holds the gateway's `workers-oauth-provider` grants (client
registrations, auth codes, refresh tokens for the *downstream* MCP clients).
Its ID is committed in `gateway/wrangler.jsonc`.

Deleting it invalidates every connector grant — clients
simply reconnect. It is **not** removed with the Worker; delete it
explicitly:

```
npx wrangler kv namespace list          # confirm ids/titles
npx wrangler kv namespace delete --namespace-id <id>
```

### Durable Object namespaces (3)

**`gateway-mcp_UserVault`**
(per-identity vault: service toggles, linked-account refresh tokens as
AES-GCM ciphertext, audit log), **`whatsapp-bridge_WhatsAppBridge`** (the
WhatsApp session: Signal keys, chats and messages), and `gateway-mcp_SmsInbox` (received SMS and send records). All SQLite-backed, all removed when their Worker
is deleted.

`whatsapp-bridge_WhatsAppBridge` holds **Signal session keys and message
history**. Deleting it means re-pairing the device (and removing the orphaned
entry from the phone's linked-devices list) and re-importing history.

`UserVault` is the only place linked upstream tokens live. Deleting
`gateway-mcp` destroys them — accounts must be re-linked on `/manage`
afterwards. It does not revoke them upstream (see *Upstream OAuth apps*).

```
curl -s -H "Authorization: Bearer $CLOUDFLARE_API_TOKEN" \
  https://api.cloudflare.com/client/v4/accounts/<account>/workers/durable_objects/namespaces
```

### R2 buckets (1)

`gateway-transit` is the `files` service's staging area (`_Transit`): uploads
through signed URLs, and copies of Gmail, WhatsApp and FreeAgent files a
sandbox asked to download. It is private; only the gateway's binding reads it.
Keys are `staged/<owner>/<id>`, and `staged/_mail/<hash>` for mails waiting to
be collected.

It must exist before the gateway is deployed. From `tools/mcp-workers`:

```
npx wrangler r2 bucket create gateway-transit
npx wrangler r2 bucket lifecycle add gateway-transit transit-expiry staged/ --expire-days 7
npx wrangler r2 bucket lifecycle list gateway-transit
```

The gateway refuses a file from the moment it is 7 days old; the lifecycle
rule only reclaims the space. Deletion is final, there is no trash. Unlinking an
account on `/manage` also deletes the files staged from it.

The rule must be limited to `staged/`. Under `drafts/` the gateway keeps the files
it attached to Gmail drafts, for as long as the draft exists, because Google drops
them on every change and cannot give them back (`gateway/src/draftfiles.ts`). A
daily cron asks Gmail about each of those drafts and deletes the files of the ones
that were sent or deleted. It deletes nothing when Gmail cannot be asked.

Deleting the Worker does not delete the bucket. Empty it, then
`npx wrangler r2 bucket delete gateway-transit`.

### Custom domains (1, hand-attached)

`mcp.xing.works` on the
`xing.works` zone, attached once via the Workers Domains API (not via
wrangler routes — the deploy token deliberately has no zone permissions).
Deleting the Worker detaches the domain; the DNS record is managed by
Cloudflare and disappears with it.

```
GET    /accounts/<account>/workers/domains        # list, find the id
DELETE /accounts/<account>/workers/domains/<id>   # only if orphaned
```

### Worker secrets

Pushed by `tools/mcp-workers/scripts/op-cf-secrets.sh <worker>` from
[`secrets.manifest.json`](../tools/mcp-workers/secrets.manifest.json); they
live only inside the Worker and die with it. Current names:

- `gateway-mcp`: `GWS_CLIENT_ID`, `GWS_CLIENT_SECRET`, `ALLOWED_EMAILS`,
  `FREEAGENT_CLIENT_ID`, `FREEAGENT_CLIENT_SECRET`, `ALLOWED_COMPANY`,
  `VAULT_KEY`, `COOKIE_SECRET`, `FILES_URL_KEY`. Optional, and not in the
  manifest until the client exists: `GOOGLE_MCP_CLIENT_ID`,
  `GOOGLE_MCP_CLIENT_SECRET` (see *The MCP client*)
- `gateway-mail`: `ATTACHMENT_SENDERS` (see *Gmail attachments by mail*)
- `whatsapp-bridge`: none. It has no upstream OAuth and no HTTP surface; the
  WhatsApp session lives in its Durable Object and nowhere else.

`VAULT_KEY` is the AES-GCM key for vault ciphertext and exists **only** in
the Worker and 1Password. Lose both and every linked account must be
re-linked; the vault rows become undecryptable.

`FILES_URL_KEY` is the HMAC key for file URL tokens (below). Rolling it
voids every outstanding URL — at most 15 minutes' worth — and nothing else;
generate a fresh one with `openssl rand -base64 32` whenever in doubt. It is
deliberately not `COOKIE_SECRET`, so a session cookie can never pass as a
file URL.

### Approvals (`/manage/approvals`)

Google's MCP servers hold some calls until the account's owner approves them.
The gateway keeps the exact request, encrypted, in the owner's vault for up to 7
days. The owner can decide in two places; whichever answers first counts:

- **In the chat**, when the client says it can show a form (MCP 2026-07-28,
  `elicitation`). Accept allows it once, Decline refuses it, and where Google
  offers "always" for one recipient or file there is a tick box for that
  (`gateway/src/chatapproval.ts`).
- **On `/manage/approvals`**, always. The agent gets an id and a link, and reads
  the outcome with `gateway_approval_result`. A question that was cancelled or
  left alone in the chat, or declined within 3 seconds, also stays here: some
  clients answer by themselves when nobody is there.

The gateway cannot see who answered in the chat. An agent that can answer its own
client's prompts, for instance through a Claude Code `Elicitation` hook, can
approve its own calls. That is accepted for the convenience. To limit it, "always
allow this tool" is offered only on the page, and decisions made in the chat are
marked so in the audit log. To take it back, stop passing the services
`askingServer` in `gateway/src/index.ts`.

An "always allow" is kept by Google for 90 days and covers every agent on the
gateway, since Google sees them as one; remove it in
[Workspace Studio](https://studio.workspace.google.com/settings).

### Signed file URLs

`https://mcp.xing.works/files/<token>` lets a sandbox with nothing but curl
upload one file into staging, or download one staged or Drive file (`curl -T file "$url"`, `curl -o file
"$url"`). The token is an opaque bearer credential, `<id>.<hmac>`: a random
128-bit id and an HMAC-SHA256 of it under `FILES_URL_KEY`. It carries no
user, account, file id, size or expiry. Those live server-side as a *grant*
(user, method, staged or Drive file id, byte limit, expiry, plus the Drive
account for a Drive file and the name and type for an upload) keyed by
the id, in a `file_url_grants` SQLite table inside `UserVault` instances
named `files-url-grants/0` … `files-url-grants/7` (shard = first character
of the id). These reuse the `USER_VAULT` binding — no extra binding or
migration — and can never collide with a real vault, whose name is an email.
A Durable Object rather than KV because a PUT URL must work exactly once:
the DO's claim is an atomic check-and-set, while KV is eventually consistent
and has no compare-and-swap. A grant lives 15 minutes; expired rows are
deleted on the next write to the shard or the next read that finds them,
and an expired grant is never honoured. The MAC is checked before any
lookup, so a forged token costs no DO call. Tokens from before 2026-10-03
(base64 JSON payloads, which exposed the user's email) are refused as
malformed. A Drive file's grant names an account, which is the label resolved when the URL is
issued, never "the default", so changing the default Drive account on
/manage cannot redirect an outstanding URL. Round 1 kept PUT claims in a
`file_url_claims` table inside each user's own vault; `VaultStore` now drops
that table on start. The route is served before the OAuth provider and takes
no other auth.
Uploads stream into the R2 bucket. One that breaks off, or is not the length it
declared, stores nothing.

Revocation: the route re-checks, on every request, that the user is still
in `ALLOWED_EMAILS` and that the Files service is still on (and Drive's
toggle, for a Drive file). After a leak, switch Files off on `/manage`; every issued URL stops
at once rather than at its expiry.

**Known exposure: tokens in Workers Logs.** The token is the URL path, and
the gateway has `observability` on, so Cloudflare's Workers Logs record
every `/files/<token>` URL with the invocation. Since 2026-10-03 the logged
URL carries only an opaque id — no email, account or file id — but it is
still a bearer credential: anyone with log read access on the Cloudflare
account can replay a GET URL (or an unspent PUT URL) for the rest of its 15
minutes. Accepted for now: it needs log read access on the Cloudflare
account, and the window is 15 minutes. To
close it, set `observability.logs.invocation_logs: false` in
`gateway/wrangler.jsonc` (losing request logs for every route), or move the
token out of the path.

`GET` or `HEAD /files/healthcheck` answers 204 with no token — the probe
for whether a sandbox's egress allowlist lets it reach the gateway.

Before the R2 bucket, `_Transit` was a folder at the root of each user's
default Drive account. Nothing reads, fills or empties it any more: file or
trash what is left in it by hand.

## Google

Everything here except the MCP client lives in one personal-account Google
Cloud project (the project id is in the private notes). **Console access needs
`authuser=<the project-owner account>` in the URL** — the other allowlisted
account gets "You need additional access" and it looks like a permissions
bug. Nothing on this side is removed by deleting Workers.

### OAuth clients — two, only one is ours

APIs & Services → Credentials lists both. **Check the type before
deleting.**

| Name | Type | Created | Owner |
|---|---|---|---|
| `gws-mcp` | Web application | 2026-08-21 | **This work** — delete on teardown |
| `GWS` | Desktop | 2026-04-18 | The `gws` CLI / op-oauth wrappers — **leave alone** |

The Desktop client is why a new one was needed at all: Google refuses
`https://` redirect URIs on Desktop clients, so a hosted Worker cannot use
it. The project has no API keys and no service accounts.

The client is named after a Worker retired on 2026-12-25. Its only redirect
URI is `https://mcp.xing.works/callback`. Its id/secret are the `mcp_client_id`
/ `mcp_client_secret` fields in 1Password. Deleting this client breaks the
gateway's identity sign-in, which is all it is used for now.

### The MCP client — its own project

From 2027-02-01 Google's terms require agents to reach a consumer account
through Google's MCP servers. The gateway does that for its clients: the
`gmail_*`, `drive_*` and `calendar_*` tools call Google's servers with grants
from a second OAuth client, stored in the vault under the `google-mcp`
namespace. There is no other way to Google's data; the existing client only
signs people in.

It sits in a separate Google Cloud project so that revoking one client's grant
cannot take the other's with it. Setting it up:

1. Enable `calendar-json.googleapis.com`, `calendarmcp.googleapis.com`,
   `drive.googleapis.com`, `drivemcp.googleapis.com`, `gmail.googleapis.com` and
   `gmailmcp.googleapis.com`.
2. Consent screen: External, published to production, for the reason below.
3. Scopes: `calendar.calendarlist.readonly`, `calendar.events.freebusy`,
   `calendar.events.readonly`, `calendar.events`, `drive.readonly`, `drive`,
   `gmail.readonly`, `gmail.compose`, `gmail.modify`, `gmail.settings.basic`.
4. A Web application client, marked as used by an AI-powered agent, with
   redirect URI `https://mcp.xing.works/callback`.
5. Put its id and secret in 1Password, add both names to
   `secrets.manifest.json`, and push them with `op-cf-secrets.sh gateway`.
6. On `/manage`: **Link a Google account**, then enable the Google Calendar
   service. It is off by default.

Without the two secrets no Google account can be linked, and the Gmail, Drive and
Calendar tools do not work.
Google makes the account's owner approve some actions: deletes always, and
usually anything that reaches other people. Those wait on `/manage/approvals`.

Accounts linked before this change were linked through the sign-in client. They
are marked "no longer used" on `/manage`: link each account again, then unlink
the old entry, which also revokes its grant. Gmail and Drive stay on the
account they used, if that one is linked again; otherwise they use the default.

### What Google's MCP servers cannot do

Drive:

- a file can be at most 10 MB in either direction (`googleMcp` in
  `gateway/src/files/types.ts`). That is the gateway's own bound, not a
  documented Google limit; raise it once a larger file has been seen to work;
- `drive_update_file` cannot replace the content of a Google Doc or Sheet, and
  takes the content and the name, description or folder in separate calls;
- `drive_search` sorts by `modifiedTime` or `viewedByMeTime` only;
- Drive reports no checksum, so a staged file is deleted only after it has been
  read back and compared;
- trashing always waits for approval.

Gmail:

- attachments on received mail are fetched by mail, see below;
- drafts, labels and filters cannot be deleted, so there are no tools for it.
  Trash and Spam cannot be set as labels: the tool says so and changes nothing;
- Google drops a draft's attachments on any change and never lists them. The
  gateway keeps copies of what it attached (see the R2 bucket) and gives them
  again; a draft that was written or edited in Gmail is refused until the owner
  says which files it has;
- a draft joins a thread only as a reply to a message in it, and Google adds the
  quoted original itself. Recipients' display names are dropped;
- `gmail_search` finds threads and shows up to 5 messages of each, not all of
  which need match. Google may leave results out; `omittedContent` says so;
- nothing states which address a draft is sent from. Check it before relying on
  a "send mail as" default.

### Gmail attachments by mail

Google's MCP server lists attachments but has no tool to download them. It can
forward a message with them, so the gateway has it forwarded to
`attachments@mail.xing.works`, an address of its own:

1. `gateway/src/mailfetch.ts` asks for the forward, with a one-time code in it;
2. Email Routing hands the mail to the **`gateway-mail`** Worker (`mail/`), which
   checks the sender and leaves the mail in the bucket;
3. the gateway, a local one included, collects it from there and stages its files
   (`gateway/src/attachmentmail.ts`).

`gmail_get_attachment`, `file_transfer` and the save and attach tools use this.

The address is no secret. A mail is kept only when its From is in
`ATTACHMENT_SENDERS`, it has a **valid DKIM signature by that From address's own
domain**, and it carries a request's code. SPF or DMARC alone is not enough. If
the sender check refuses a mail that has a code, the agent is told the reason,
including which domains did sign it.

Set it up once:

1. **Signature.** Each sending domain must sign its own mail. Gmail addresses do.
   For a Google Workspace domain, open Admin console → Apps → Google Workspace →
   Gmail → **Authenticate email**, generate a record, add it to the domain's DNS
   (`google._domainkey`), then press **Start authentication**. Without that,
   Google signs as `*.gappssmtp.com`, which is refused.
2. **Worker.** `npm run deploy:mail`. It accepts nothing until step 3.
3. **Senders.** Set the addresses the Gmail account sends as, comma-separated:
   `npx wrangler secret put ATTACHMENT_SENDERS -c mail/wrangler.jsonc`. They are
   settings, not credentials, and are stored only on the Worker because this repo
   is public. Deploys keep them.
4. **Routing.** In **Email Service → Email Routing** onboard `xing.works`, then add
   `mail` under its **Settings → Subdomains**. Cloudflare adds the MX and SPF
   records. Then add a rule: `attachments@mail.xing.works` → **Send to a Worker** →
   `gateway-mail`. No catch-all. The deploy token has no zone permissions, so
   this is not in `wrangler.jsonc`.
5. Ask an agent for an attachment. Google will want the send approved: check the
   recipient and allow **that recipient** always, never the whole tool.

What to expect:

- the first attachment of a message takes as long as the mail does. After 25
  seconds the tool says to ask again; nothing is sent twice within 10 minutes;
- files are kept like any staged file, 7 days, and reused for 6; unlinking the
  account deletes them;
- Email Routing refuses mail over 25 MiB as sent, about 18 MB of files;
- every fetched message leaves a copy in Sent. The gateway does not remove it,
  since trashing needs an approval each time;
- a read-only connector cannot fetch attachments, as it takes a send.

### Consent screen (Google Auth Platform)

- **Publishing status: In production; user type: External.** This matters
  operationally: in *Testing* mode Google expires refresh tokens after 7
  days, which would break linked accounts weekly. Do not click "Back to
  testing".
- **OAuth user cap: 2 of 100 used.** The cap counts distinct accounts that
  have ever granted consent, applies for the **lifetime of the project, and
  cannot be reset**. Re-linking an account already counted does not consume
  another slot; onboarding a new account does.
- **Data Access lists no scopes.** Scopes are requested per authorization at
  runtime, so the source of truth is
  [`gateway/src/google.ts`](../tools/mcp-workers/gateway/src/google.ts)
  (identity: `openid email`; link: readonly, or the write set), not the
  console. Because those sensitive scopes were never submitted for
  verification, every link shows the **"Google hasn't verified this app"**
  interstitial — Advanced → "Go to xing.works (unsafe)" is the expected path,
  not a misconfiguration.
- **Publishing now needs a home page and a privacy policy** on an authorized
  domain: `https://mcp.xing.works/` and `https://mcp.xing.works/privacy`
  (`gateway/src/about.ts`). The policy says what the gateway stores and who
  receives it; change it when that changes.
- The app's display name is **xing.works**, which is what the consent screen
  says and what to look for when revoking per-account.
- Never add the `cloud-platform` scope: Workspace accounts then die on Google
  Cloud session reauth (`invalid_rapt`).

### Per-account consent

Each linked account holds its own grant, and grants outlive the
infrastructure. Revoke at myaccount.google.com → Data & privacy →
Third-party apps & services ("Linked apps"), entry **xing.works** — once per
allowlisted account, signed in as that account.

## FreeAgent

### Apps — two, only one is ours

dev.freeagent.com/apps lists both. **Check the creation date before
deleting.**

| Name | Created | Owner |
|---|---|---|
| `freeagent-mcp` | 2026-08-21 | **This work** — delete on teardown |
| `Freeagent CLI` | 2013-05-05 | The `freeagent` CLI, removed from this repo on 2026-12-25 — not part of this stack |

`freeagent-mcp` is named after a Worker retired on 2026-12-25. Its only
redirect URI is `https://mcp.xing.works/callback`. Its OAuth identifier and secret are the `mcp_client_id` /
`mcp_client_secret` fields in 1Password.

The app page also manages secrets directly — "Generate new secret" adds one
and each row has its own **Revoke**. Rolling a secret there means
re-running `op-cf-secrets.sh gateway` after pasting the new value into 1Password.

### Per-company approval

FreeAgent has **no token-revocation endpoint**, so unlinking on `/manage`
only drops the stored token — the upstream grant stays live. To actually
revoke: FreeAgent → Settings → Approved Applications (as the authorizing
user), or destroy the app in the developer dashboard.

Only one company can ever be linked: the callback compares the subdomain
from `GET /v2/company` against `ALLOWED_COMPANY` and refuses anything else,
which is why the FreeAgent tools carry no `account` parameter.

## 1Password

All under the Private vault. **The `mcp_*` fields were added by this work;
the sibling fields on the same items belong to the local CLIs and
op-oauth wrappers — deleting those breaks the CLIs.**

| Item | Fields to delete on teardown | Leave alone |
|---|---|---|
| `mcp-gateway` (secure note, created for this) | the whole item: `vault_key`, `cookie_secret`, `files_url_key` | — |
| `Google` (login) | `mcp_client_id`, `mcp_client_secret`, `mcp_allowed_emails` | `gws_client_id`, `gws_client_secret`, `gws_refresh_token`, `gws_access_token`, `gws_expires_at`, and the login itself |
| `FreeAgent` (login) | `mcp_client_id`, `mcp_client_secret`, `mcp_allowed_company` | `client_id`, `client_secret`, `access_token`, `refresh_token`, and the login itself |
| `cloudflare.com` (login) | `api_token_wrangler-mcp-workers` | the login, OTP, other tokens |

Item references are in
[`secrets.manifest.json`](../tools/mcp-workers/secrets.manifest.json) as
`op://` paths. To inspect fields without exposing values (run from the
persistent op shell, per the repo's 1Password rule):

```
op item get <item> --vault Private --format json \
  | python3 -c 'import json,sys; [print(f["label"], f["type"], len(f.get("value") or "")) for f in json.load(sys.stdin)["fields"]]'
```

## Credentials

**Deploy token** — a user API token named `wrangler-mcp-workers`, stored as
the `api_token_wrangler-mcp-workers` field on the `cloudflare.com` item.
Scoped to Workers Scripts/KV/Secrets Store/R2 write, tail + observability
read, account settings read, user details read. Deliberately **no zone
permissions** (hence the Workers Domains API for custom domains).

Tokens can only be listed, rolled, or deleted from
dash.cloudflare.com/profile/api-tokens — the API refuses token endpoints
when authenticating with an account-scoped token. A dead duplicate token of
the same name exists from a mistaken first creation; delete it there too.

## claude.ai connectors

Custom connectors are per-account UI state, invisible to any API here.
Disconnect and remove them in claude.ai → Settings → Connectors:
**Gateway** (`https://mcp.xing.works/mcp`) and, if still present, the older
**GWS** and **FreeAgent** connectors.

Note: claude.ai caches a connector's tool list. After changing the server's
catalog, use the connector's ⋯ menu → **Refresh tools list**; newly appearing
tools do not inherit a group's "Always allow" and prompt once each.

## Local and repo artifacts

- Worktree `~/works/home/toolbox-wt-mcp-workers` (see `git worktree list`).
- `tools/mcp-workers/*/.wrangler/` — local build/state caches, gitignored.
  Safe to delete; regenerated by `wrangler dev`.
- `tools/mcp-workers/node_modules/` — reinstall with `npm install`.
- Nothing in the local CLI stack (op-gws) is touched by this
  work. The op-mcp socket bridge and the local whatsapp-bridge that used to sit
  alongside it were retired once the gateway reached parity.

## Teardown order

Reverse of creation, so nothing is orphaned:

1. **claude.ai** — disconnect and remove the custom connectors (otherwise
   they linger, failing).
2. **Upstream consents** — revoke per account, so no live grant outlives the
   infrastructure: **xing.works** in each allowlisted Google account's Linked
   apps (signed in as that account), and FreeAgent → Settings → Approved
   Applications. FreeAgent's has no API equivalent; it is this click or
   nothing.
3. **Workers** — `wrangler delete` both. Takes the Durable
   Objects (including the vault and its encrypted tokens) and detaches the
   custom domains.
4. **KV namespace** — delete it explicitly; it survives step 3.
5. **Custom domains** — verify none are orphaned; delete any that are.
6. **Upstream OAuth apps** — delete the MCP client together with its Google
   Cloud project, the **Web** client `gws-mcp` (not the
   Desktop `GWS`) and the FreeAgent app `freeagent-mcp` (not `Freeagent
   CLI`). Deleting either sibling breaks the local CLIs. The Google project
   itself can stay: its consent screen and lifetime user cap are shared with
   the CLI client.
7. **Staging** — empty and delete the `gateway-transit` bucket; it survives
   step 3. If a `_Transit` folder is still at the root of a user's default
   Drive, trash that too.
   Remove `mcp.xing.works` from the claude.ai code-execution egress
   allowlist and from the cloud Code environment's network allowlist.
8. **Cloudflare API tokens** — delete `wrangler-mcp-workers` (and its dead
   duplicate) in the dashboard.
9. **1Password** — delete the `mcp-gateway` item and only the `mcp_*` fields
   listed above. Leave the CLI fields alone.

## Retired

`gws-mcp` and `freeagent-mcp`, the standalone Workers that came before the
gateway, were deleted on 2026-12-25 with their KV namespaces and custom domains.
The upstream OAuth client and app that share their names are **still in use**:
the gateway authenticates through them.
