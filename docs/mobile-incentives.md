# Mobile app: Sales Incentives module (+ manager file rules)

All paths are relative to the API base the app already uses (the same one in front of `/invoices/...`). Every call needs `Authorization: Bearer <token>`.

> **This replaces the previous version of this document.** The "Admin types a % in a popup" design was dropped before release. These are gone:
> - `GET /users/my-incentives`
> - the `incentives` / `incentiveStatus` / `incentiveEvents` fields on invoices
> - `incentivePrompt`

---

## 1. How incentives work now

1. The Admin sets a **company incentive %** in Users & Roles. Each user with the **Sales** role follows it or has their own custom %.
2. When an invoice becomes **fully paid**, the system automatically creates an **Incentive** for the sales person assigned to that invoice's **deal**.
   - The amount is % × the invoice grand total (with tax).
   - It is frozen in the tenant currency at that moment.
3. Users with the **"Manage Incentives"** role permission (Admin always; typically Finance) move it through stages and record the payout.

**Stages**

| status | meaning |
|---|---|
| `pending` | Created automatically, not paid out yet |
| `paid` | Paid out. Has `payment.method` + `payment.paidOn` |
| `on_hold` | Paused. `statusNote` holds the reason |
| `rejected` | Won't be paid. `statusNote` holds the reason |
| `cancelled` | Set by the system only: the invoice stopped being paid (or was deleted) before payout. It comes back as `pending` if the invoice is paid again |

`needsReview: true` means the incentive was already paid out, but the invoice later stopped being paid or was deleted.

**Payment methods:** `cash`, `cheque`, `upi`, `bank_transfer`, `online`, `other`.

When the method is `other`, the payment may also have `otherName`, the name typed by the person who paid (e.g. "Gift card"). It is optional, at most 50 characters. Show `otherName` if it is filled, otherwise show "Other".

**Who sees what.** The server enforces this; the app just shows what it gets.

| user | sees | can change |
|---|---|---|
| Role has `permissions.incentives` (Admin always) | every incentive + analysis | yes |
| Team manager (`permissions.team_manager`) | their team's | no |
| Sales role | their own | no |
| anyone else | nothing (empty list) | no |

**What the mobile app needs:**
- **Sales:** a "My Incentives" screen (list + detail) and the dashboard numbers.
- **Managers:** the same screens show their team's incentives.
- **Managing** (stages and payments) can stay web-only for now. Endpoints are listed in 2.6 in case you add it.

When to show the menu entry: the plan includes invoices (`planFeatures.invoices !== false`) **and** the user is one of:
- a Sales role user;
- a team manager;
- a user whose role has `permissions.incentives`.

---

## 2. Endpoints for the app

### 2.1 `GET /incentives/summary`

Dashboard card data.

```json
{
  "scope": "own",
  "currency": "INR",
  "totals": { "earned": 2596, "paid": 1416, "outstanding": 1180, "count": 3, "needsReview": 0 },
  "byStatus": {
    "pending": { "count": 1, "amount": 1180 },
    "paid": { "count": 1, "amount": 1416 },
    "on_hold": { "count": 0, "amount": 0 },
    "rejected": { "count": 0, "amount": 0 },
    "cancelled": { "count": 1, "amount": 850 }
  },
  "byPerson": null,
  "potential": { "total": 590, "count": 2 },
  "recent": [
    {
      "_id": "...",
      "invoiceNumber": "TZI-0001",
      "dealName": "Acme renewal",
      "status": "paid",
      "tenantAmount": 1416,
      "percentage": 12,
      "invoicePaidAt": "2026-12-01T10:00:00Z",
      "salesPerson": "Ravi K"
    }
  ]
}
```

- `scope` is `own`, `team` or `all`.
- `earned` = pending + paid + on hold. Rejected and cancelled are not counted.
- `outstanding` = pending + on hold.
- `byPerson` is a list for team/all scope and `null` for own.
- `potential` is what the sales person will earn once their unpaid invoices are paid (see 2.5). It is `null` for team/all scope. Show it as "Waiting on client payment", separate from `earned`.

### 2.2 `GET /incentives`

The paged list.

**Query parameters (all optional):**

| param | values |
|---|---|
| `status` | `pending`, `paid`, `on_hold`, `rejected`, `cancelled`, `needs_review` |
| `search` | invoice number or deal name |
| `from` / `to` | `YYYY-MM-DD`, filters on the invoice paid date |
| `tz` | minutes between UTC and the phone's time, same sign as JavaScript `getTimezoneOffset()` (India = `-330`). Send it with `from`/`to` so a day means the user's day |
| `salesPerson` | user id (team/all scope only) |
| `method` | payment method |
| `sort` | `newest` (default), `oldest`, `amount` |
| `page` | page number |
| `limit` | default 25, max 200 |

**Response:**

```json
{
  "scope": "own",
  "canManage": false,
  "currency": "INR",
  "page": 1, "limit": 25, "total": 3, "pages": 1,
  "byStatus": { "...": "same shape as summary, for the same filters, any status" },
  "needsReview": 0,
  "facts": {
    "people": 8, "earnedThisMonth": 980.5,
    "lastPaidOn": "2026-12-15T06:30:00Z", "topMethod": { "method": "upi", "otherName": "", "count": 28 },
    "pendingLongestDays": 40, "pendingOver30": 17,
    "onHoldLongestDays": 12, "onHoldBiggest": 90, "reviewAmount": 61.2
  },
  "incentives": [ { "...": "Incentive row, see 2.3" } ]
}
```

- `facts` is optional extra information for the summary cards, for the same filters. `lastPaidOn` and `topMethod` are `null` when nothing is paid. Send `tz` so "this month" and the days follow the user's clock.

### 2.3 Incentive row

The same shape is used in the list, by-invoice and detail responses.

```json
{
  "_id": "...",
  "invoice": "invoiceId",
  "invoiceNumber": "TZI-0001",
  "deal": "dealId",
  "dealName": "Acme renewal",
  "salesPerson": { "_id": "...", "firstName": "Ravi", "lastName": "K", "email": "...", "profileImage": "...", "status": "Active" },
  "percentage": 10,
  "percentSource": "company",
  "baseAmount": 11800, "amount": 1180, "currency": "INR",
  "tenantCurrency": "INR", "tenantBaseAmount": 11800, "tenantAmount": 1180,
  "invoicePaidAt": "2026-12-01T10:00:00Z",
  "status": "paid",
  "statusNote": "",
  "payment": { "method": "upi", "otherName": "", "paidOn": "2026-12-10T06:30:00Z", "reference": "UTR123", "notes": "" },
  "needsReview": false,
  "reviewReason": "",
  "createdAt": "...", "updatedAt": "..."
}
```

- `percentSource` is `company`, `custom` or `manual` (changed by hand).
- If the sales person's account was deleted, `salesPerson` still has `_id` and the saved full name in `firstName` (with an empty `lastName`), plus `deleted: true`. Show the name as usual; there is no email or profile image.
- `payment` is `null` unless the incentive is paid. For a paid one, show how long it took: calendar days from `invoicePaidAt` to `payment.paidOn`, e.g. "After 6 days".
- Show `tenantAmount` with `tenantCurrency` as the main figure.
- `amount` with `currency` is the same incentive in the invoice's currency. Show it small when the two currencies differ.

### 2.4 `GET /incentives/:id`

The detail screen. Returns the row above plus:

- `canManage`
- `invoiceInfo`: `{ _id, invoiceNumber, total, currency, status, paidAt }`, or `null` if the invoice was deleted.
- `dealInfo`: `{ _id, dealName, stage }`, or `null`.
- `paymentRecordedBy`, `paymentRecordedAt`
- `canSeeHistory`: `false` for a sales person looking at their own incentive. `history` is then an empty list: hide the whole History section.
- `history[]`, newest first: `{ action, fromStatus, toStatus, note, changes, at, by, description }`.
  - `by` is the person's name, or `"System"`.
  - `description` is ready to display, e.g. "Incentive of INR 1,180.00 paid to Ravi K on Invoice #TZI-0001 via UPI".

If the user can't see the incentive, the server returns **404**.

### 2.5 Other read endpoints (optional for mobile)

- `GET /incentives/potential`: the logged-in sales person's unpaid and partially paid invoices, with what each will bring.
  - returns `{ currency, percentage, total, count, invoices: [{ _id, invoiceNumber, dealName, status, dueDate, tenantAmount }] }`, where `_id` is the invoice id;
  - an estimate at today's %. The final amount is fixed when the invoice is fully paid;
  - users without the Sales role get an empty result.
  - On the web, tapping "Waiting on client payment" opens the invoice list showing only these invoices. Do the same in the app, if the user has `permissions.invoices`.
- `GET /incentives/export`: same filters as 2.2, without paging. Returns `{ scope, currency, total, incentives: [row] }`. The web app builds its Excel sheet from this.
- `GET /incentives/insights?period&salesPerson&tz`: everything the web Analysis tab shows.
  - `period` is `overall` (default, all time), `this_month`, `last_month`, `this_quarter` or `this_year`. `tz` is as in 2.2.
  - `range`: `{ from, to, prevFrom, prevTo }`. A running period is compared with the same days of the previous one. `to` and `prevTo` are exclusive. For `overall`, `range`, `earned.before`, `growth` and `speed.averageBefore` are `null`.
  - `earned`: `{ now, before }`.
  - `waiting`: pending incentives right now, not limited by the period: `{ count, amount, zones: { new, waiting, late }, items: [{ _id, invoiceNumber, salesPerson, amount, days, zone }] }`. Zones are 0–7, 8–30 and over 30 days, each `{ count, amount }`. `items` is longest first, at most 25 per zone; the totals always cover all.
  - `stages`: same shape as `byStatus`, for invoices paid in the period.
  - `methods`: `[{ method, name, count, amount }]` paid out in the period. `name` is empty except for `other` payments that were given a name: each name is its own entry. The web shows this as a ring, sized by `count`.
  - `months`: `[{ month: "2026-12", amount }]`, earned per month. Last 6 months, or 12 for `overall` and `this_year`.
  - `speed`: days from the invoice being paid to the incentive being paid, for payouts in the period: `{ count, average, averageBefore, zones, fastest, slowest }`. `average` is `null` when nothing was paid out. `fastest` and `slowest` are `{ _id, invoiceNumber, salesPerson, days }`.
  - `top`: `[{ _id, name, sales, earned, count }]`, most sales first. `sales` is the total of their paid invoices.
  - `growth`: `[{ _id, name, now, before }]` per person.
  - `top` and `growth` are `null` for a sales person, or when `salesPerson` is given.
- `GET /incentives/analysis?from&to&salesPerson`
  - returns `{ scope, currency, totals, byStatus, byMonth: [{ month: "2026-12", earned, paid, count }] }`;
  - plus `byPerson` for team/all scope;
  - plus `byMethod` for all scope.
- `GET /incentives/invoice/:invoiceId` returns `{ canManage, incentives: [row + events[]] }`. Use it on an invoice detail screen if the app has one.
- `GET /incentives/invoice-map` returns `{ invoiceId: { _id, status, tenantAmount, tenantCurrency, percentage, salesPerson, needsReview } }`. Use it for an icon in an invoice list.

### 2.6 Managing endpoints (only if you build it)

These need `permissions.incentives` (or Admin). Everyone else gets **403**.

- **`PATCH /incentives/:id/status`**
  - Body: `{ status, note?, payment? }`.
  - `status` is `pending`, `paid`, `on_hold` or `rejected`. `cancelled` is not allowed (400).
  - When `status` is `paid`, `payment` is required: `{ method (required), otherName?, paidOn (ISO date, defaults to now), reference?, notes? }`. `otherName` is only kept when `method` is `other`; show its field only then.
  - Moving a paid incentive to another stage clears its payment. The old payment stays in the history.
- **`PATCH /incentives/:id/payment`**: edit `{ method, otherName, paidOn, reference, notes }` while the incentive is `paid`.
- **`PATCH /incentives/:id/amount`**
  - Body: `{ percentage }` or `{ tenantAmount }`, plus an optional `note`.
  - Not allowed when the incentive is `paid` or `cancelled` (400).

- **`PATCH /incentives/bulk/pay`**: mark many as paid with one payment.
  - Body: `{ ids: [...], payment: { method (required), otherName?, paidOn, reference?, notes? } }`, up to 200 ids.
  - Only `pending` incentives are paid. Any others are skipped.
  - Returns `{ paidCount, paidAmount, currency, skipped: [{ _id, invoiceNumber, reason }] }`. Always check `skipped`: the call returns 200 even if some were not paid.

The three single-incentive calls return the full detail (2.4). Errors come back as `{ "message": "..." }` with status 400, 403, 404 or 409. **409** means someone else changed the same incentive at that moment: show the message and reload it.

The % settings (`/incentives/settings...`) are Admin-only and web-only.

---

## 3. Notifications

All incentive notifications use type `invoice`. Their meta looks like this:

```json
{ "incentiveId": "...", "event": "incentive_created", "incentive": true }
```

**There is no `invoiceId` in this meta.**

| `meta.event` | title | sent to |
|---|---|---|
| `incentive_created` | Incentive Earned | sales person |
| `incentive_paid` | Incentive Paid | sales person |
| `incentive_rejected` | Incentive Rejected | sales person |
| `incentive_on_hold` | Incentive On Hold | sales person |
| `incentive_edited` | Incentive Updated | sales person |
| `incentive_review` | Incentive Needs Review | Admins |

**On tap:** if `meta.incentiveId` exists, open the incentive detail (`GET /incentives/:id`). Check this **before** the existing `invoiceId` handling.

---

## 4. Deal activity timeline

The deal activity response can now include entries like this:

```json
{
  "type": "invoice_incentive",
  "description": "Incentive of INR 1,180.00 (10%) created for Ravi K on Invoice #TZI-0001",
  "performedBy": { "id": null, "name": "System" },
  "timestamp": "...",
  "incentiveId": "..."
}
```

- One entry is added per incentive history step: created, paid, on hold, rejected, edited, cancelled, and so on.
- `performedBy.id` is `null` for automatic steps.
- Suggested icon: green money icon.

---

## 5. Changes for team managers (files), unchanged from before

- **Leads and deals:** on their team's and attached records, managers can view, preview, download and upload attachments and images. They **cannot delete** a saved file: the update returns **403** "Only the Admin can delete or trash records". Hide the delete button on saved files for managers.
- **Document Hub:** managers see their team's documents. They can open them, mark them viewed and comment, but cannot delete them.
- **New lead/deal timeline types:**
  - `image_uploaded`: "Image uploaded: photo.jpg"
  - `file_deleted`: "Attachment deleted: quote.pdf"
  - `file_restored`: "Attachment restored: quote.pdf"

---

## 6. Checklist

- [ ] "Incentives" menu entry, following the visibility rule in section 1.
- [ ] List screen (`GET /incentives`): stage filter chips and totals.
- [ ] Detail screen (`GET /incentives/:id`): payment info, and history only when `canSeeHistory` is `true`.
- [ ] Dashboard card (`GET /incentives/summary`), with "Waiting on client payment" from `potential` for sales persons.
- [ ] Notification tap with `meta.incentiveId` opens the detail.
- [ ] Deal timeline shows `invoice_incentive`.
- [ ] Remove anything built against the old `/users/my-incentives`, if you started on it.
- [ ] Managers: no delete button on saved files; handle 403.
