---
id: bm-8
title: "Phase 2: Cloud sync of tournaments and player lists (Neon Postgres)"
status: in-review
priority: high
assignee: "Claude (David Solheim seat)"
lease_expires: ""
scope: Drizzle + @neondatabase/serverless tables tournaments and player_lists with checked-in drizzle-kit migrations, session- and owner-checked sync route handlers, first-sign-in import prompt, last-write-wins sync with a status indicator, guarded db:migrate applied to the Neon dev branch only
acceptance: Unauthenticated sync requests get 401 and other users' rows 404; import prompt remembered per user; stale version 409 resolved by LWW on the client; sync status visible to signed-in users; guests unchanged; build and tests pass with no DATABASE_URL; db:migrate refuses the production endpoint without ALLOW_PROD_MIGRATION=1
files:
  - package.json
  - bun.lock
  - drizzle.config.ts
  - drizzle/
  - scripts/db-migrate.ts
  - lib/db/
  - lib/sync/
  - app/api/sync/
  - app/layout.tsx
  - lib/auth/session-user.ts
  - lib/storage.ts
  - contexts/TournamentContext.tsx
  - components/sync/
  - components/layout/Header.tsx
  - components/player/PlayerListManager.tsx
  - app/tournament/new/page.tsx
  - hooks/useLocalStorage.ts
  - tests/fixtures/auth-mocks.ts
  - tests/unit/helpers/sync.ts
  - tests/unit/sync-engine.test.ts
  - tests/unit/sync-server.test.ts
  - tests/unit/sync-coordinator.test.ts
  - tests/unit/db-guard.test.ts
  - tests/e2e/sync.spec.ts
  - README.md
  - AGENTS.md
commit: "27898c7674cf237482587eaab68e3064f31ac325"
reason: ""
---

Store signed-in users' tournaments and player lists in Neon Postgres. Teton BM-8. Plan: BM-5. Depends on Phase 1 (BM-7).

Done on local `dev` (== origin/bm-8-9-sync-share at 7e27e7f, PR #7, which includes the second PR #7 review fix 4762d95); the fix for the review of 7e27e7f is on top (27898c7), not pushed. Commits on `dev`: 5854eaf (feature), f1aa20b and 0515c0d (Codex review fixes), 6d0d8bf (PR #7 Codex review fixes). The ids below (a07b775, 423ddce, c8cfc50) are the same work before the rebase; they survive on `backup/dev-pre-rebase-20261129`.

- Drizzle 0.45.4 + @neondatabase/serverless 1.2.1 (1.2.2 was 2 days old) + drizzle-kit 0.31.11. `drizzle/0000_sync_tables.sql`: tournaments and player_lists (id, owner_id, name, data jsonb, version, updated_at, created_at), primary key (id, owner_id) because ids are made in the browser, index on owner_id.
- `app/api/sync/[collection]` and `/[id]` with injected deps (`lib/sync/handlers.ts`): 401 first, 403 when `X-Sync-User` isn't the session user, owner-scoped 404, 409 with the current record on a stale revision (version + created_at), 503 without DATABASE_URL. Lazy DB client (`lib/db/client.ts`).
- Client engine (`lib/sync/engine.ts`, `runner.ts`, `coordinator.ts`): last write wins by the latest local edit time (uploads carry `editedAt`, stored as updated_at capped at now()); edits made while a download is in flight are never overwritten; server deletes only for deletes the user made (a record that only went missing is downloaded again); conditional retries; per-user bookkeeping in localStorage shared by tabs, passes serialized with Web Locks; work for a signed-out account is cancelled.
- Import prompt on first sign-in (Import / Keep on this device, remembered per user; Not now asks again); records created while signed in upload without asking (persisted as pending). Header sync status: Synced / Syncing / Offline / Sync error / Sync off.
- `db:generate`, `db:migrate` (`bun --no-env-file scripts/db-migrate.ts`): guard prints only the endpoint id, refuses ep-muddy-cake-bc262ddo without ALLOW_PROD_MIGRATION=1, refuses host / hostaddr overrides. Migration applied to the Neon dev branch only: ep-soft-fog-bc6lxru0 (guard check printed it first).

Codex review (`codex review --base origin/dev`, then `--commit 423ddce`): 8 + 3 findings, all in BM-8, all fixed with a regression test each (each test fails with its fix reverted). None declined.

Verified locally:
- At a07b775: lint 0 errors / 1 warning, typecheck, test:typecheck, unit 108/108, build, no-env build, Chromium e2e 75/75.
- At c8cfc50 / HEAD bca7d6c: unit 144/144, lint, both typechecks, build, no-env build; Chromium e2e 85/85 with `--workers=2`. With the default 6 workers the machine's renderers crashed (`Target crashed`, `ERR_INSUFFICIENT_RESOURCES`) in the heavy elimination/data/pages specs; commit 44bbd02, which had passed 82/82, crashed the same way, so it is machine memory pressure, not these changes.
- Against the dev branch with throwaway owner ids (rows removed, 0 left): create / revision update / stale 409 / delete + re-create / old-generation 409 / 403 for a switched session / millisecond revision on a microsecond created_at row.
- Not verified end to end: a real signed-in browser session (no account created, no email sent). The signed-in UI ran in e2e against a mocked Neon Auth session and sync API.

PR #7 Codex GitHub review (2026-11-29): 3 findings, all real, all fixed in 6d0d8bf with regression tests (each fails with its fix reverted). None declined.
- P1 `lib/sync/runner.ts`, edit during the list request: planning used change notes from before `api.list()`, so an edit made while it was in flight had no (or an older) time, lost to a newer server copy, and the pull overwrote it. The runner now re-reads the stored notes once the list returns (`readNotes`, from the coordinator's localStorage copy, merged with `mergeConcurrentNotes`) and notes any unrecorded edit, then plans. Tests: coordinator "an edit made while the list request is in flight…" and engine "an edit made while the list is in flight…" fail without it; coordinator "…competes with the time it was made…" fails if only the `now()` fallback is kept (an older local edit would beat a newer remote one).
- P2 `lib/sync/coordinator.ts`, delete during the first upload: `noteLocalChanges` dropped the deleted id from `pending` before `noteLocalDeletes` ran, so no delete was noted and the next pass downloaded the record again. `recordLocalChange` now records deletes first, and `noteLocalChanges` keeps a delete note for a pending record that isn't tracked yet while it stays gone; without that a later change in the same collection would drop it. After a pass, `mergeConcurrentNotes` keeps notes only for tracked records (a delete of a record that never uploaded is done) and not for content the server copy already has. Tests: coordinator "a new record deleted while its first upload is in flight stays deleted", "that delete survives other changes…", "…never uploaded leaves no bookkeeping behind", plus engine tests for both rules.
- P2 `components/player/PlayerListManager.tsx`, stale editor: `listName` / `players` were set when a list was selected, so after sync updated it while being viewed, Edit opened the old values and Update wrote them over the download. Edit now loads the editor from the list as saved (also drops values left by a cancelled edit). Test: e2e sync.spec "editing a player list starts from the copy sync downloaded while it was open" (fails with `Friday regulars` instead of `Friday league` without the fix).
- `codex review --commit HEAD` on 6d0d8bf: no actionable findings.

Verified at 6d0d8bf: lint 0 errors / 1 warning (AccountMenu, existing), typecheck, test:typecheck, unit 152/152, `bun run build` (Next loads `.env.production.local` and `.env.local` for `next build` by default; the build makes no DB connection). Chromium e2e at e2ec310 (same code as 6d0d8bf; e2ec310 only changed this ticket) was 86 passed / 0 failed in 3.2 minutes on dts-4 (`bunx playwright test --project=chromium --workers=2 --reporter=line`, empty DATABASE_URL). No database touched: e2e ran with `DATABASE_URL` set to empty for `next dev` (`bun --env-file=test-results/no-database.env x playwright …`), so the share pages took the unconfigured 404 path; no db:migrate.
- Suggestion from the bracket-maker-a3 seat (not changed here): sync.spec "a tournament created while signed in still uploads after a reload" spends ~29 s on setup under heavy load (two reloads plus cold compiles) and can hit the 30 s timeout; `test.slow()` on it would make it robust.

PR #7 Codex GitHub review of e2ec310 (2026-11-29 11:16 PM MST, review 6107666889): 4 findings, 3 in BM-8 (the 4th, ShareButton, is on bm-9). All real (each reproduced before fixing), all fixed in 4762d95 with regression tests that fail with their fix reverted. None declined.
- P1 `lib/sync/runner.ts`, edits after planning: a pull read the local hash only when its own request started, so a record edited while an earlier record's request was in flight was downloaded over (the pass still said synced). Pulls now compare with the hash from the snapshot the plan was made from (`plannedHashes`). Same window for uploads: a planned push sent the edit time from planning, so a second edit made meanwhile could lose a 409 to an older remote edit and be overwritten; the runner now refreshes the change notes (`readNotes` + `mergeConcurrentNotes`, then `noteLocalChanges`) before every record, not only after the list. Tests: coordinator "a record edited while an earlier download is in flight…", engine "an edit made while an earlier download is in flight…" (pull guard), coordinator "a record edited again before its planned upload competes with the latest edit time" (refresh).
- P1 `lib/sync/engine.ts`, colliding ids across accounts: localStorage is shared, so after A → B → A with no edits, B's download of a shared id looked like A's edit and was uploaded into A's row (reproduced: A's row became B's data, version 2). `contentHeldByOtherUsers` (`lib/sync/meta.ts`) reads the other accounts' bookkeeping: content another account tracks ('synced') or has an unsynced edit note for ('unsynced'). `noteLocalChanges` doesn't note it and `planSync` never pushes it: this account's copy is downloaded over 'synced' content, 'unsynced' content is left alone, and the record is forgotten (copy kept) if this account's row is gone. A record new to an account is also not downloaded over another account's unsynced edit (that offline edit was lost on the next account's sign-in). This account's own notes of the same content still win. Tests: coordinator "switching accounts A → B → A never uploads B's download into A's row", "an account's edit that hasn't uploaded yet is not downloaded over by the next account"; engine noteLocalChanges / planSync / meta cases. Not covered: a guest (signed-out) edit of another account's copy is still taken as the next account's edit, since nothing records which copy it was made on.
- P2 `components/player/PlayerListManager.tsx`, cross-tab: the page listened only for the window-local sync event, and the other tab's passes find nothing to download (shared bookkeeping), so it kept the old list and Edit + Update wrote it over the download. `onSavedDataChange` (`lib/storage.ts`) also follows `storage` events for the key; the new-tournament list picker uses it too. Test: e2e sync.spec "a player list another tab downloaded shows here, and editing starts from it" (two tabs sharing one mocked account; `mockSyncApi` now takes a page or a context).

Verified at 4762d95: lint 0 errors / 1 warning (AccountMenu, existing), typecheck, test:typecheck, unit 160/160, production build from a clean copy with no `.env*` files and no DATABASE_URL (as CI; not run in place, since `next build` there loads `.env.production.local`). Chromium e2e 88/88 (`--workers=2`; `DATABASE_URL` set empty for `next dev`, so no database touched; no db:migrate). A first run went 86/88: two double-elimination specs timed out across a `next dev` reload caused by editing lib/sync files while it ran; the clean rerun passed.

PR #7 Codex GitHub review of 7e27e7f (2026-11-30 12:04 AM MST, review 6108065936): 1 finding, real (reproduced before fixing), fixed in 27898c7 with regression tests that fail with the fix reverted. Not declined.
- P2 `lib/sync/runner.ts`, a download that can't be stored: `savePlayerLists` and the `useLocalStorage` setter caught a failed write (localStorage over its quota) without telling `local.apply`, so the runner read back the unchanged cached record and tracked its old hash against the new server revision. Later passes saw matching revisions and hashes, never downloaded it again and said synced (reproduced: tracked version 2 with the old content, still the old copy once there was room). A delete from another device that couldn't be stored was forgotten while the local copy stayed, as an untracked record. `LocalCollection.apply` now returns `saved`: `savePlayerLists` and the `useLocalStorage` setter return whether the write succeeded, and `applySyncedTournaments` writes with `onlyIfSaved` (the page keeps showing what is stored) and returns it. When a download or a drop isn't saved, the runner keeps the tracked revision and reports `error` (Sync error); a later pass tries again. Tests: engine "a download this browser cannot store (storage full) keeps its old revision and is retried", "a delete from another device this browser cannot store is retried, never uploaded again"; e2e sync.spec "downloads this browser cannot store (storage full) are retried, not reported synced" (`localStorage.setItem` throws QuotaExceededError for the data keys). The e2e fails if the adapters don't report the failure, if the runner ignores it, or if the context shows the unsaved copy.

Verified at 27898c7: lint 0 errors / 1 warning (AccountMenu, existing), typecheck, test:typecheck, unit 162/162, Chromium e2e 89/89 (`--workers=2`; `DATABASE_URL` set empty for `next dev`, so no database touched; no db:migrate), production build from a clean copy with no `.env*` files and no DATABASE_URL.
- Flaky before this change (not fixed here): player-lists.spec "requires a name and at least one player" and tournament-creation.spec "requires a name and enough players" sometimes miss their toast; both click a button right after navigating, probably before the page has hydrated. One full run here went 87/89 on those two, and a 3× repeat of both specs failed each once. With `--repeat-each=5` on both specs, the 7e27e7f sources failed 1 of 70 (tournament-creation) and these sources 0 of 70; the final full run passed 89/89.
