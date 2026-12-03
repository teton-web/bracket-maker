---
id: bm-hardening-2-follow-ups
title: "Follow-ups after account isolation and share-page handling"
status: open
priority: medium
assignee: ""
lease_expires: ""
scope: Sync edit bookkeeping during in-flight uploads and backup restore, legacy migration leftovers in guest storage, offline account cache, scoped records that share IDs across accounts, round-robin player/round limits, Swiss configured-round compatibility, and legacy CSV name import
acceptance: In-flight revert edits are kept; signed-in backup replacements persist through the next sync; migrated then deleted records do not reappear from the guest key; unambiguously distinct guest copies stay separate; offline reloads can still open the last account cache without treating a failed session lookup as a sign-out; an account can sync its own copy of an ID that another local account also holds; new round-robin schedules stay within the persisted round limit and older larger ones remain readable; already-progressed Swiss events whose configured round count is above the shared cap remain readable; older one-name-per-line CSV exports with commas in names import as a single name
files:
  - lib/sync/runner.ts
  - lib/backup.ts
  - lib/sync/local-data.ts
  - lib/sync/coordinator.ts
  - contexts/TournamentContext.tsx
  - lib/validators.ts
  - lib/playerListIO.ts
created: "2026-12-03T08:29:41Z"
teton_key: ""
teton_task_id: ""
---

Follow-ups after the account-isolation and share-page work on `bm-hardening-2`. None of these block the current PR.

1. If a signed-in edit is uploaded and the user then changes the record back to the previously tracked contents before that upload finishes, keep the revert as a newer local edit so the next pass does not replace it with the just-uploaded copy. Add a test that pauses the upload between the two edits.

2. When a signed-in user restores a backup in Replace mode, record successful replacements of already-tracked records as account edits before the next sync, so the restored working copy is kept and synced.

3. After a legacy record is copied into the account key, persist a migration marker or remove that exact source from the guest key, so deleting the account copy does not make the old guest copy visible again. Leave any distinct guest-edited version in place.

4. After a full reload without a network session, still allow opening the previously selected account's offline working copy, without treating a failed session lookup as a sign-out or exposing that copy after an explicit sign-out.

5. If two accounts on the same browser hold the same record ID in separate working copies (for example after restoring the same backup), let the active account upload its own copy. Limit foreign-ID checks to shared guest and legacy data, not records already stored under the active account.

6. Align round-robin creation and generation with the persisted round limit (the form can still accept 257 players, which generates 257 rounds that the schema then rejects). Keep previously saved larger schedules readable.

7. Keep already-progressed Swiss events readable when their configured round count is above the shared cap, without rewriting that count if play has already gone past it.

8. When importing older one-name-per-line player-list CSV exports, keep comma-containing names in a single cell instead of taking only the first parsed field.
