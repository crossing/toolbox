---
name: freeagent
description: Manage FreeAgent bills, bank transactions, explanations and their attachments. Uses the MCP gateway's freeagent_* tools and file_transfer; covers paging, locked periods, attachments and reverse-charge VAT.
---

# FreeAgent Skill

Reconciling bank transactions, managing bills, and pulling accounting reports out of
FreeAgent, all through the **MCP gateway**. There is no CLI: it was removed on
2026-12-25 once the gateway covered it.

## When to Use
- When you need to list or create bills in FreeAgent.
- When you need to see unexplained bank transactions.
- When you need to reconcile a transaction by adding an explanation.
- When you need to attach a receipt or invoice (PDF/Image) to a bill, expense or
  transaction explanation, read an attachment, or remove one — see Attachments below.

## Tools

The hosted MCP gateway (connector "Gateway", `https://mcp.xing.works/mcp`) exposes
twenty-two `freeagent_*` tools. They hold their own FreeAgent tokens,
so they cost no 1Password authorization, reads and writes both execute directly, and
every write is recorded in the gateway's audit log. `freeagent_bill_delete`,
`freeagent_explanation_delete` and `freeagent_attachment_delete` are destructive and take
`confirm: true`.

| Task | Gateway tool |
|------|--------------|
| List bank accounts | `freeagent_bank_accounts_list` |
| List transactions | `freeagent_bank_transactions_list` |
| Show one transaction | `freeagent_bank_transaction_get` |
| List bills | `freeagent_bills_list` |
| Create a bill | `freeagent_bill_create` |
| Change a bill, or stop it recurring | `freeagent_bill_update` (`recurring: "off"`) |
| Delete a bill | `freeagent_bill_delete` (`confirm: true`) |
| Create an explanation | `freeagent_explanation_create` |
| Approve a guessed explanation | `freeagent_explanation_approve` |
| Delete an explanation | `freeagent_explanation_delete` |
| List / create expenses | `freeagent_expenses_list`, `freeagent_expense_create` |
| Balance sheet / P&L / trial balance | `freeagent_balance_sheet`, `freeagent_profit_and_loss`, `freeagent_trial_balance` |
| VAT returns: status, box figures | `freeagent_vat_returns_list`, `freeagent_vat_return_get` |
| Look up contacts, categories, users | `freeagent_contacts_list`, `freeagent_categories_list`, `freeagent_users_list` |
| **Attach a file** | `file_transfer` to `freeagent:bill\|explanation\|expense/<id>` (see below) |
| Show an attachment's metadata | `freeagent_attachment_get` |
| Copy an attachment out (e.g. to Drive) | `file_transfer` from `freeagent:attachment/<id>` |
| Delete an attachment | `freeagent_attachment_delete` (`confirm: true`) |

Record arguments take absolute API URLs rather than ids, e.g.
`https://api.freeagent.com/v2/contacts/123`.

An explanation needs exactly one of `category` (ordinary spending or income),
`paid_bill` (a payment settling a bill) or `transfer_account` (a transfer between own
accounts; the matching transaction on the other account is explained automatically).
Approving one clears `marked_for_review` on a bank-feed guess.

Money to or from a director or employee also takes `paid_user` (from
`freeagent_users_list`). A director lending the company money is the Director Loan Account
category (907) plus `paid_user`; FreeAgent refuses the category alone for money in.
`paid_user` without a category is FreeAgent's Smart User Payment, which allocates the
money to what that user is owed.

`freeagent_bill_update` changes only the fields it is given and returns the bill read back.
It does not touch line items. FreeAgent does not document how to stop a bill recurring, so
`recurring: "off"` is checked on the bill afterwards; if it did not take, the tool says so —
set `recurring_end_date` instead.

The VAT tools only read. A return is named by the last day of its period; its
`breakdown.rows` carry boxes 1-9. Filing stays in the FreeAgent web UI.

An expense's value is negative for money the user paid out. Its `currency` is the invoice
currency; FreeAgent converts to the company's own.

In a trial balance, use `display_nominal_code` to cross-reference FreeAgent's reports.

### Paging and filters

`freeagent_bills_list`, `freeagent_expenses_list`, `freeagent_bank_transactions_list` and
`freeagent_contacts_list` return one page at a time:

```
{ bills: [...], page: 1, per_page: 25, next_page: 2, order: "newest", total: 412 }
```

| Argument | Tools | Notes |
|---|---|---|
| `page`, `per_page` | all four | `per_page` is 1-100. Defaults: 25 for bills, 100 for the rest. |
| `next_page` (result) | all four | `null` on the last page. Pass it back as `page` to continue. |
| `sort` | bills, expenses, bank transactions | `newest` (default), `oldest`, or `upstream` (FreeAgent's own order, not by date; one request). |
| `sort` | contacts | FreeAgent's own: `name` (default), `created_at`, `updated_at`; `-` prefix for descending. |
| `view` | all four | Bills: `all`, `open`, `overdue`, `open_or_overdue`, `open_or_overdue_payments`, `open_or_overdue_refunds`, `paid`, `recurring`, `hire_purchase`, `cis`. Expenses: `recent`, `recurring`. Bank transactions: `all`, `unexplained`, `explained`, `manual`, `imported`, `marked_for_review`. |
| `from_date`, `to_date` | bills, expenses, bank transactions | `YYYY-MM-DD`. |
| `updated_since` | all four | ISO 8601 timestamp. |
| `contact` | bills | Contact API URL or bare id. |

FreeAgent documents no order for bills, expenses or bank transactions, and its live order
is not by date: an unfiltered bills call returned the 25 oldest (2010), and expenses come
back interleaved across years. So for `newest` and `oldest` the gateway reads every
matching record (pages of 100, up to 1000 records), sorts on `dated_on` and returns the
requested page; `total` is the matching count. Past 1000 matches it returns FreeAgent's own
page with `order: "upstream"` and a `note` — narrow with `from_date`/`to_date` or `view`.
If a record is added or removed while the list is read, the page carries a `note` saying so.

### Locked periods

Records in a locked accounting period carry `is_locked: true` and a `locked_reason`. Every
gateway read puts these first in each record. A locked record refuses edits and
attachments: FreeAgent answers `422 attachable is locked`, and `file_transfer` turns that
into an error that names the lock. A paid bill in an open period still takes attachments.
Check `is_locked` before attaching.

### Attachments

The create tools cannot carry a file. Create the record through the gateway and note
the returned URL; `<id>` is its last path segment. Then attach a file the gateway can
reach (Drive, Gmail, WhatsApp) server-side with the `gateway-files` skill:

```
file_transfer from=gmail:<messageId>/<attachmentId> to=freeagent:bill/<id> description="Receipt"
```

The cap is 5 MB. Read the record back to confirm the attachment landed; its `attachment`
shows `id`, `file_name`, `content_type` and `file_size`. FreeAgent's expiring download
URLs (`content_src*`) are never returned. To get the bytes out, use
`file_transfer from=freeagent:attachment/<id> to=drive:folder/<folderId>`.

To replace a wrong attachment, delete it with
`freeagent_attachment_delete attachment_id=<id> confirm=true`, then attach again. Both
steps fail on a locked record.

A file that exists only on local disk goes up first with the `gateway-files` signed-URL
recipe, then attaches by its `drive:` ref.

## Log the gaps you hit

When the gateway has no tool for a task, use the FreeAgent web UI or hand it to the user,
then record the gap. Read `bd show mcp-ysf` first and only file a new child if it is not
already there:

```bash
bd create "gateway: <what is missing>" --parent mcp-ysf -p 2 -l gateway,mcp \
  -d "<the task>"
```

## VAT on purchases from overseas suppliers

B2B services bought from suppliers outside the UK (SaaS
subscriptions, cloud, domains) fall under the HMRC reverse charge (VAT Notice 741A
s.5). Record them with `sales_tax_rate: "0"` and `ec_status: "Reverse Charge"` — FreeAgent then
accounts for the notional 20% in VAT-return boxes 1 and 4 and the value in boxes 6
and 7. Omitting the EC status books the purchase as a plain zero-rated UK cost and
under-reports the return.

`freeagent_bill_create` accepts neither a sales tax rate nor an EC status, so a
reverse-charge *bill* cannot be recorded correctly through it — record it as an
explanation or expense, or edit the bill in the FreeAgent web UI. Tracked as `mcp-ysf.9`.
