---
id: bm-hardening-2-follow-ups
title: "Follow-ups after account isolation and share-page handling"
status: open
priority: medium
assignee: ""
lease_expires: ""
scope: Offline account cache on reload without a network session
acceptance: Offline reloads can still open the last account cache without treating a failed session lookup as a sign-out and without exposing that cache after explicit sign-out or session revocation
files:
  - contexts/TournamentContext.tsx
  - components/sync/SyncProvider.tsx
  - components/auth/AccountMenu.tsx
created: "2026-12-03T08:29:41Z"
teton_key: ""
teton_task_id: ""
---

Remaining follow-ups after the account-isolation and share-page work on `bm-hardening-2`:

1. **[Open]** After a full reload without a network session, still allow opening the previously selected account's offline working copy, without treating a failed session lookup as a sign-out or exposing that copy after an explicit sign-out. (Deferred from `bm-hardening-4` to avoid weakening session-revocation / unconfigured-auth isolation boundaries without a dedicated design for offline session state.)

2. **[Done in PR #13 / `35fd257`]** Align round-robin creation and generation with the persisted round limit (`MAX_ROUND_ROBIN_PLAYERS = 64`), while keeping previously saved larger schedules readable (`MAX_LEGACY_ROUND_ROBIN_PLAYERS = 512`).

3. **[Done in PR #13 / `35fd257`]** Keep already-progressed Swiss events readable when their configured round count is above the shared cap, without rewriting that count if play has already gone past it.
