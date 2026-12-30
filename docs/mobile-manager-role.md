# Backend update: Team Manager role — what the mobile app needs

**Backend:** merged to `main`, live now.
**Scope:** the app is used by **sales persons and team managers**. Nothing was removed or renamed, so existing screens keep working.

- **Part A** is for every user.
- **Part B** is the new manager experience.

---

## Who is who

| User | How to detect it (login / `GET /users/me` → `role`) | What they work on |
|---|---|---|
| Admin | `role.name === "Admin"` | Everything. (The Admin isn't a mobile user.) |
| **Team Manager** | `role.name !== "Admin"` **and** `role.permissions.team_manager === true` | Their team's leads and deals, plus single records the Admin attached them to. **No leads or deals of their own.** |
| Sales person | anything else | Only their own leads and deals (unchanged). |

- The team is the set of users whose `reportsTo` is the manager's id.
- The role name is free text ("Sales Manager", "Regional Head", …). **Always check `team_manager`, never the name.**

```js
const isManager = (role) =>
  !!role && role.name?.toLowerCase() !== "admin" && !!role.permissions?.team_manager;
```

---

## PART A — Changes for every user

### A1. Follow-up notes have an author
`lead.followUpNotes[]` items now include:
```json
"createdBy": { "_id": "...", "firstName": "Ravi", "lastName": "K", "role": { "name": "Sales Manager" } }
```
- Show it on each note, for example "Ravi K (Sales Manager) · Dec 8, 10:30 AM".
- It's `null` on older notes, so show the date only.
- It comes populated in `GET /leads/getAllLead`, `GET /leads/getLead/:id` and the add/edit/delete note responses.

### A2. Timeline shows the person's role
`GET /leads/:id/activity` and `GET /deals/:id/activity`: `performedBy` now has `role`.
```json
"performedBy": { "id": "...", "name": "Ravi K", "role": "Sales Manager" }
```
- Show "Ravi K (Sales Manager)". If `role` is null, show the name only.
- **New event type `manager_changed`**, with the text "Manager set to X" or "Manager removed". Use a generic icon.

### A3. Activity list (Call / Meeting / Task) has a creator
`GET /activity` items now include `createdBy` (`firstName`, `lastName`, `role.name`), or null. Optional, but you can show "by Name (Role)".

### A4. Notification wording
The types and `meta` are unchanged. The text now names the actor and their role instead of always "Admin", for example "New Lead Assigned by **Sales Manager Ravi K**". There's nothing to do if the app shows `title`/`message` as sent.

### A5. Security fixes
- `PATCH /leads/:id/followup` returns **403** when the user can't act on the lead. Show `message` as a toast.
- On `GET /leads/getAllLead` and `GET /deals/getAll`, an `assignee` filter for someone outside the user's scope returns an **empty list**.

---

## PART B — Team Manager in the app

### B1. Lists: no new endpoints
The **same endpoints** already return the right records for a manager, because the server scopes them:

- `GET /leads/getAllLead`, `GET /deals/getAll`, the dashboard, calendar/follow-ups, pending/missed follow-ups, `GET /leads/rejected`, `GET /activity`;
- they return **the team's records** plus **records the Admin attached the manager to** (`record.manager === me`).

What to change in the app:

- **Show the assignee on every row and card.** A manager's list contains several people's records, so "Assigned to: Name" is needed.
- **Optional assignee filter:** send `assignee=<memberId>` using ids from `GET /users/my-team`.

### B2. New endpoints for managers
**`GET /users/my-team`** returns the manager's team (an empty list for non-managers). Use it for the "Assign to" picker and the filter.
```json
{ "users": [ { "_id", "firstName", "lastName", "email", "mobileNumber", "profileImage", "status", "role": { "name" }, "reportsTo", "createdAt" } ], "total": 3 }
```
**Hide members with `status: "inactive"` in the picker.** The server rejects them.

**`GET /users/my-team-summary`** returns the data for the manager's home card. Non-managers get `{ "isManager": false }`.
```json
{
  "isManager": true,
  "members": [ { "_id", "firstName", "lastName", "email", "status", "role": { "name" } } ],
  "teamCount": 4,
  "activeCount": 3,
  "attached": {
    "leadCount": 2, "dealCount": 1,
    "leads": [ { "_id", "leadName", "status", "assignTo": { "firstName", "lastName" } } ],
    "deals": [ { "_id", "dealName", "stage", "assignedTo": { "firstName", "lastName" } } ]
  }
}
```
- `attached` lists records **outside the team** that the Admin gave this manager, at most 8 of each, newest first.
- Suggested card: "My team · 4 members (3 active)" with the member list, plus "Assigned to you from outside your team: 2 leads, 1 deal".

### B3. What a manager can and can't do

| Action | Team record | Attached record (outside team) | Endpoint / error |
|---|---|---|---|
| View, edit, status/stage, follow-ups, notes, convert lead → deal | ✅ | ✅ | same endpoints as sales |
| **Reject a lead** | ✅ | ✅ | `PATCH /leads/:id/reject` (existing) |
| **Reassign** | ✅ to an active team member only | ❌ | `400` "You can only assign … to your active team members"; `403` "Only the Admin can reassign this lead/deal" |
| Un-assign (empty assignee) | ❌ | ❌ | `400` "A lead must stay assigned to one of your team members" |
| **Delete / Trash** | ❌ | ❌ | `403` "Only the Admin can delete or trash records" |
| Change the record's `manager` | ❌ | ❌ | silently ignored (Admin only) |

App UI for a manager:

- **Hide** Delete, Trash and bulk delete.
- **Show** Reject on leads. Deals have no reject in the product.
- On an **attached** record (one not assigned to a team member), show the assignee **read-only**. You can test `record.manager?._id === me && !teamIds.includes(assigneeId)`.
- Show every server `message` as a toast. The server is the final check.

### B4. Creating leads/deals as a manager
`POST /leads/create` and `POST /deals/createManual` work as before, **but `assignTo` / `assignedTo` is required** and must be an **active team member**.

- A manager has no own records, so the form must **not default to "me"**.
- Otherwise the server returns `400` "Please assign this lead/deal to one of your active team members".
- Bulk import by a manager is spread across their active team automatically.

### B5. Notifications a manager receives
| Title | When | `meta` |
|---|---|---|
| "Lead Added for You to Manage" / "Deal Added for You to Manage" | The Admin attached them to one record | `{ recordManagerAttached: true, itemType: "lead"\|"deal", itemId, itemName, leadId/leadName or dealId/dealName }` → open that lead or deal |
| "Leads Added for You to Manage" | Bulk attach by the Admin | `{ recordManagerAttached: true, itemType: "lead", count }` → open the leads list |

They're the same `type: "task"`, the same socket event `new_notification` and the same notification list API as today.

### B6. Fields on lead/deal responses (now useful for managers)
| Field | Meaning |
|---|---|
| `manager` | `{ _id, firstName, lastName, ... }` or null: the manager attached to this record by the Admin. On a lead/deal detail page you may show "Manager: Name". |
| `managerHistory` | Internal history. Ignore it; the timeline already shows it as `manager_changed`. |
| `reportsTo` (on users) | The sales person's manager id. Optional "My manager" on the profile. |

---

## No change
- Login and tokens.
- A sales person's screens and permissions, including delete/trash of their own records.
- Tasks, targets, calendar, notifications list.

---

## Quick test
**Sales person**
- [ ] A note written by a manager shows "Name (Sales Manager)". Older notes still render.
- [ ] Timeline shows "Name (Role)", and a "Manager set to …" entry doesn't break the screen.
- [ ] Gets a notification naming the manager when the manager reassigns or rejects their lead.

**Manager**
- [ ] Login → manager detected via `team_manager`. The home card shows team and attached counts.
- [ ] Leads/Deals lists show team records with the assignee name. The member filter works.
- [ ] Create a lead → must pick a team member. Inactive members are hidden.
- [ ] Reassign a team lead to another member works. Reassign is read-only on an attached record.
- [ ] No Delete/Trash buttons. If called anyway, a 403 toast appears.
- [ ] Reject a team lead → the sales person is notified.
- [ ] The Admin attaches the manager to a lead → notification → tapping it opens the lead.
