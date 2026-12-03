---
id: bm-hardening-2-follow-ups
title: "Follow-ups after account isolation and share-page handling"
status: open
priority: medium
assignee: ""
lease_expires: ""
scope: Offline account cache on reload without a network session, round-robin player/round limits, and Swiss configured-round compatibility
acceptance: Offline reloads can still open the last account cache without treating a failed session lookup as a sign-out; new round-robin schedules stay within the persisted round limit and older larger ones remain readable; already-progressed Swiss events whose configured round count is above the shared cap remain readable
files:
  - contexts/TournamentContext.tsx
  - lib/validators.ts
created: "2026-12-03T08:29:41Z"
teton_key: ""
teton_task_id: ""
---

Remaining follow-ups after the account-isolation and share-page work on `bm-hardening-2`:

1. After a full reload without a network session, still allow opening the previously selected account's offline working copy, without treating a failed session lookup as a sign-out or exposing that copy after an explicit sign-out.

2. Align round-robin creation and generation with the persisted round limit (the form can still accept 257 players, which generates 257 rounds that the schema then rejects). Keep previously saved larger schedules readable.

3. Keep already-progressed Swiss events readable when their configured round count is above the shared cap, without rewriting that count if play has already gone past it.
