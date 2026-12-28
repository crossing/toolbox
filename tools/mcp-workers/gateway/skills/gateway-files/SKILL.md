---
name: gateway-files
description: Move files between Drive, Gmail, WhatsApp and FreeAgent through the MCP gateway by ref, without bytes in the conversation; and upload or download files from a sandbox with signed curl URLs. Use whenever a file has to go from one service or surface to another.
---

# Gateway files

The gateway's `files` service moves files **by ref**. A ref is a short string naming
where a file is; the gateway fetches and delivers the bytes itself. Nothing passes
through the conversation, so a 20 MB PDF costs the same few tokens as a 2 KB one.

Use it instead of base64 round-trips (`gmail_get_attachment` → `drive_create_file`,
`whatsapp_download_media` → `whatsapp_send_file`) whenever nobody needs to *read* the file.

## Refs

| Kind | Syntax | Where ids come from |
|---|---|---|
| Drive file | `drive:<fileId>` | `drive_search`, `drive_get_file` |
| Gmail attachment | `gmail:<messageId>/<attachmentId>` | `gmail_get_message` |
| WhatsApp media | `wa:<chatJid>/<messageId>` | `whatsapp_list_messages` |
| FreeAgent attachment | `freeagent:attachment/<id>` | `attachment.id` on a bill, expense or explanation; `freeagent_attachment_get` |
| Staged file | `transit:<id>` | `file_upload_url`, `file_download_url`, or a transfer to `drive:folder/_Transit` |

Sinks (only valid as `to`):

| Sink | Syntax |
|---|---|
| Drive folder | `drive:folder/<folderId>`; also `drive:folder/root` |
| Staging area | `drive:folder/_Transit` (not a Drive folder, despite the name; see below) |
| Gmail draft without attachments | `gmail:draft/<draftId>` (from `gmail_list_drafts`, not a message id) |
| WhatsApp send | `wa:send/<phone in international format, or JID>` |
| FreeAgent attachment | `freeagent:bill/<id>`, `freeagent:explanation/<id>`, `freeagent:expense/<id>` |

**Accounts.** Append `?account=<label>` to a `drive:` or `gmail:` ref (or sink) to pick a
linked account; labels come from `gateway_list_accounts`. Without it each service uses its
own default from the management page. A "not found" error naming an account usually
means the file lives in a different one, so retry with `?account=`.

## Tools

| Tool | Use |
|---|---|
| `file_stat(ref)` | Name, type, size, md5. Check a file against a cap before sending it. |
| `file_transfer(from, to, name?, …)` | Any source to any sink, server-side. |
| `file_upload_url(name, mime_type, size)` | Signed PUT URL into the staging area for a sandbox. |
| `file_download_url(ref)` | Signed GET URL for any ref, for a sandbox. |

**Every gateway write tool requires `caller`**, including all of the tools above except
`file_stat`. It goes into the audit log so a send or an upload can be traced back to the
session that made it. In Claude Code, pass `claude-code <$CLAUDE_CODE_SESSION_ID> — <session
title>`. In a claude.ai chat or a Cowork task, pass the surface and the conversation title.

### Routing with `file_transfer`

```
file_transfer from=gmail:<msg>/<att>       to=drive:folder/<PARA folder id>  name="2026-10-03 Invoice.pdf"
file_transfer from=drive:<fileId>          to=gmail:draft/<draftId>
file_transfer from=wa:<chatJid>/<msgId>    to=drive:folder/<folderId>
file_transfer from=drive:<fileId>          to=wa:send/447700900111  confirm=true
file_transfer from=gmail:<msg>/<att>       to=freeagent:bill/<billId>  description="Receipt"
file_transfer from=freeagent:attachment/<id>  to=drive:folder/<folderId>
```

- **A staged file sent to a Drive folder is filed.** The gateway uploads it, checks that
  Drive has the same bytes, then deletes the staged copy. Use the new `drive:` ref after that.
- **Drive to Drive in the same account is free.** Drive copies the file; no bytes go
  through the Worker.
- **Google Docs, Sheets and Slides are exported** when the sink is not Drive: Docs, Slides
  and Drawings to PDF, Sheets to xlsx. Pass `export_mime_type` for another format. A
  `name` without the export's extension gets it appended.
- **`wa:send/` needs `confirm: true`.** A send cannot be undone. Confirm only when the
  person asked for that send to that recipient.
- The result reports `mode`: `moved` (filed out of staging), `copied`, or `streamed` (the
  source is still there). When the file landed in Drive or staging it gives the new `ref`.
- **FreeAgent records in a locked accounting period refuse attachments.** Check
  `is_locked` on the bill, expense or explanation first. The error names the lock.
- **FreeAgent attachments** are read with `freeagent_attachment_get` (metadata only) and
  removed with `freeagent_attachment_delete` (`confirm: true`). Their expiring download
  URLs never reach the conversation; the gateway fetches one only while streaming.

The older pair tools (`drive_save_gmail_attachment`, `drive_save_whatsapp_media`,
`gmail_attach_drive_file`, `whatsapp_send_drive_file`) are now wrappers over
`file_transfer`. They are deprecated, so use `file_transfer` in new work.

## Sandbox recipe: upload and download with curl

Use this when the code runs somewhere that holds bytes on disk but can only reach the
gateway over HTTPS: a cloud Code session, a routine, or the claude.ai code sandbox.

**Upload a local file:**

1. Get the size: `stat -c %s report.pdf` (or `wc -c < report.pdf`).
2. Call `file_upload_url` with `name="2026-10-03 Report.pdf"`, `mime_type="application/pdf"`
   and `size=<bytes>`. It returns `{ref, url, method: "PUT", expires_at, curl}`.
3. Run the `curl` line with `<path>` replaced:

   ```bash
   curl -sS --fail-with-body -T report.pdf "<url>"
   ```

   The response is JSON `{ref, name, mimeType, size, md5, expires_at}`. Compare `md5` with
   `md5sum report.pdf` when integrity matters.
4. `ref` is a `transit:` ref. File it with `file_transfer` into a PARA folder, which gives
   it a `drive:` ref, or send it on to Gmail, WhatsApp or FreeAgent. It is not a Drive file
   yet, so `drive_*` tools and `drive_attachments` cannot see it.

**Download any ref to local disk:**

1. Call `file_download_url` with the ref. Drive and staged files are served directly.
   Gmail, WhatsApp and FreeAgent refs are first copied into staging, which needs the write
   grant. In that case the returned `ref` is the copy.
2. Run the `curl` line it returns:

   ```bash
   curl -sS --fail-with-body -o report.pdf "<url>"
   ```

**URL rules:**

| Rule | Detail |
|---|---|
| Lifetime | 15 minutes. |
| Credential | A URL is a bearer credential. Never put it in a note, a commit or a message. |
| PUT is single-use | A failed upload burns the URL; ask for a new one. |
| PUT size | Content-Length is required, and `curl -T` sends it. The body may not exceed `size`. |
| Expired or reused URL | Returns 410. Ask for a fresh URL. |

**Egress:** the sandbox must be allowed to reach the gateway host. Probe it first:

```bash
curl -sI https://mcp.xing.works/files/healthcheck | head -1   # expect: HTTP/2 204
```

If the probe returns a proxy block or a connection error instead of a status line, the
host is missing from that surface's egress allowlist. Allowlists live in claude.ai
settings: code-execution network egress for chat, and the environment's network access
for cloud Code and routines. Tell the person which surface is blocked rather than
working around it.

## Draft attachments: always send the whole list

Google drops a draft's attachments on every change to it, even to its text, and never
says which files it had. So the refs are the only record of them, and each change goes
round from staging again:

1. **Get a ref for every file.** `file_upload_url` for local files; `drive:`, `gmail:`,
   `wa:` and `freeagent:attachment/` refs work as they are.
2. **Create the draft with all of them:**

   ```
   gmail_create_draft to=… subject=… body=…  attachment_refs=[{ref: "transit:<a>"}, {ref: "drive:<b>", filename: "Final.pdf"}]
   ```

   It returns each attachment with its `ref`. Keep that list, with the draft id.
3. **For any change, send the whole list again** in one `gmail_update_draft`: to add a file,
   the old refs and the new one; to remove one, the rest; to change only the text, all of
   them with the new `body`.

   ```
   gmail_update_draft draft_id=… body=…  attachment_refs=[{ref: "transit:<a>"}, {ref: "drive:<b>", filename: "Final.pdf"}, {ref: "transit:<c>"}]
   ```

- Pass each `filename` override again too; it is not remembered.
- Every file is fetched before the draft is touched. If a fetch fails, the draft is as it was.
- **A timeout is different: Google may still save the change.** Large files can take a minute.
  Do not resend straight away. Wait a minute, then look at `gmail_list_drafts`: a new
  `message.id` on the draft means the change was made. After a `gmail_create_draft`, look for
  a draft with that subject instead.
- An update answers with the new list as `addedAttachments`, and `removedAttachments: ["*"]`.
  That is normal: the old list was replaced.
- Attaching leaves the staged copy in place, but it still expires after 7 days. If the draft
  may be changed later than that, file the documents in Drive and use their `drive:` refs.
  Filing deletes the staged copy, so replace the old ref in your list.
- **You do not have the refs** (another session made the draft, or the person added files in
  Gmail): the gateway cannot read those attachments. Ask the person for the files, or to make
  the change in Gmail. Never replace a list you do not know.
- `file_transfer` to `gmail:draft/<draftId>` attaches one file to a draft that has none.
- `remove_attachments: ["*"]` leaves the draft with no attachments.

## `_Transit`

`_Transit` is the gateway's own staging area. It is not in Drive and nobody can browse it:
the `transit:` ref is the only way to a staged file, so keep it until the file is filed.

- **File it as soon as its home is known**, with `file_transfer` into the PARA folder.
- **Seven days, then gone for good.** There is no trash to recover a staged file from.
  `expires_at` says when.
- **Unlinking an account deletes** whatever was staged from it.
- Never treat `_Transit` as storage. A file still there is a file nobody filed.

Older uploads may still sit in a Drive folder called `_Transit`. Those keep their `drive:`
refs, and filing one moves it without changing its id. A daily sweep trashes them after 7 days.

## Size ceilings

A transfer over a cap is refused before any bytes move, with both numbers in the error.

| Path | Ceiling | Why |
|---|---|---|
| Drive → Drive folder (same account) | none | server-side move or copy |
| Any other source → Drive folder | 10 MB | one base64 message to Google |
| Any source → `_Transit` | 100 MB | keeps staging small |
| Gmail attachment as a source | 25 MB, encoding included | arrives by mail |
| Google-native export | 10 MB | Drive's export limit |
| WhatsApp media as a source | 100 MB (32 MB if the message has no size) | bridge streaming ceiling |
| FreeAgent attachment as a source | streamed; the sink's cap applies | read from FreeAgent's storage |
| → Gmail draft | 10 MB for all its files | one base64 message to Google |
| → WhatsApp send | 5 MB | bridge send limit |
| → FreeAgent attachment | 5 MB | conservative; base64 in JSON |
| Signed PUT upload | 100 MB | Workers request body limit |

For anything larger than a sink takes, put it in Drive and send a Drive link instead.
