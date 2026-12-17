---
id: bm-hardening-7
title: "Enforce 200-character name length cap across UI inputs, storage, imports, backups, and cloud sync"
status: in-review
priority: high
assignee: "Antigravity (agy)"
lease_expires: ""
scope: Define a single shared 200-character name limit constant and surrogate-safe clamp helper, enforce the cap across all tournament/player/player-list name inputs and submission/creation paths, clamp names in CSV/JSON player-list import, backup parse/restore, localStorage load/save, and sync read/download/PUT handling while preserving legacy over-long records without sync loops or data loss
acceptance: One exported constant (MAX_NAME_LENGTH = 200, with MAX_SYNC_NAME_LENGTH derived from it) and clampName helper govern all tournament, player, and player-list names; every name UI input enforces maxLength={MAX_NAME_LENGTH} and clamps on change/submit without changing UX for normal names; server sync PUT never stores names over 200 UTF-16 code units in data or the name column while keeping legacy/older-client records syncing without hash-mismatch loops or conflicts; CSV/JSON import, backup parse/restore, storage load/save, and sync local-data read/download clamp over-long names; legacy over-long records in localStorage or the cloud survive without failing validation or creating dirty/re-upload loops; unit and E2E tests cover the helper, every path, legacy survival, and UI caps
files:
  - lib/validators.ts
  - lib/sync/types.ts
  - lib/sync/handlers.ts
  - lib/sync/engine.ts
  - lib/sync/coordinator.ts
  - lib/sync/legacy-hashes.ts
  - lib/sync/runner.ts
  - lib/sync/local-data.ts
  - lib/storage.ts
  - lib/backup.ts
  - lib/playerListIO.ts
  - contexts/TournamentContext.tsx
  - components/player/PlayerForm.tsx
  - components/player/PlayerListManager.tsx
  - components/player/ImportExportButtons.tsx
  - app/tournament/new/page.tsx
  - tests/unit/validators.test.ts
  - tests/unit/csv.test.ts
  - tests/unit/backup.test.ts
  - tests/unit/sync-server.test.ts
  - tests/unit/sync-engine.test.ts
  - tests/unit/sync-coordinator.test.ts
  - tests/unit/player-list-manager.test.ts
  - tests/unit/account-isolation.test.ts
  - tests/e2e/tournament-creation.spec.ts
  - tests/e2e/player-lists.spec.ts
created: "2026-12-16T20:45:00Z"
commit: "cba1422"
reason: ""
teton_key: ""
teton_task_id: ""
---

Completed on local branch `bm-hardening-7` (commits `3716bbf`, `e8c0039`, `c0e6fff`, `cba1422`):

- **Shared name cap, validators, storage, imports, backups, and sync (`3716bbf`)**:
  - Defined `MAX_NAME_LENGTH = 200`, `clampName`, `normalizeNameInput`, and `clampRecordNames` in `lib/validators.ts`, and derived `MAX_SYNC_NAME_LENGTH = MAX_NAME_LENGTH` in `lib/sync/types.ts` with no duplicated 200-character name constants. `clampName` caps to UTF-16 code units, trims trailing high surrogates when a non-high-surrogate prefix exists so surrogate pairs are not split at the boundary, and never returns an empty string for a non-empty input.
  - Updated `PlayerSchema`, `TournamentSchema` / `StoredTournamentSchema`, `PlayerListEntrySchema`, and `PlayerListSchema` in `lib/validators.ts` to use `NameSchema` (`z.string().min(1).transform((name) => clampName(name))`), which automatically covers `validateTournament`, `partitionTournaments`, `validatePlayerList`, `partitionPlayerLists`, `lib/backup.ts` (`parseBackupFile` and `restoreBackup`), `lib/share/server.ts`, and sync download application (`tournamentsFromRecords` and `localPlayerListsFor`).
  - **Server-side sync validation choice (clamp vs. reject)**: Chose clamping in `lib/sync/handlers.ts` (`normalizeSyncData` / `putRecord`) rather than rejecting over-long names with `400`. Rejecting on name length would strand records already stored in the cloud or queued offline by older open clients. Clamping both the display `name` column and `data` (via `clampRecordNames`) guarantees no PUT stores any tournament, player, or player-list name longer than 200 UTF-16 code units while existing records and older clients continue syncing. Because `lib/sync/runner.ts` tracks `sentHash` on PUT (and `hashRecord(stored.data)` on pull) and compares cloud revisions via `(version, createdAt)`, server-side clamping causes no repeated re-uploads or conflict loops for older clients, and newer clients converge cleanly on the clamped copy.
  - **Legacy local and cloud records**: Updated `lib/storage.ts` (`loadTournaments`, `loadPlayerLists`, `saveTournaments`, `savePlayerLists`, `savePlayerList`) to clamp names without dropping legacy or oversized entries, and updated `lib/playerListIO.ts` (`parseCSV`, `parseJSON`) to trim and clamp imported player and list names. Updated `lib/sync/local-data.ts` (`serializeTournament`, `serializePlayerList`, `readLocalTournaments`, `readLocalPlayerLists`, `migrateLegacyAccountStorage`), `lib/sync/engine.ts`, and `lib/sync/runner.ts` to attach an optional `legacyHash` only when reading legacy localStorage shortened a name; unchanged legacy tracked records stay clean (no dirty marks or loops, and remote deletes still drop locally), pre-upgrade queued offline edits preserve their timestamp and upload clamped, and subsequent edits sync the clamped version normally.
  - Added unit tests across `tests/unit/validators.test.ts`, `tests/unit/csv.test.ts`, `tests/unit/backup.test.ts`, `tests/unit/sync-server.test.ts`, `tests/unit/sync-engine.test.ts`, and `tests/unit/sync-coordinator.test.ts`.
- **UI inputs and tournament context (`e8c0039`)**:
  - Added `maxLength={MAX_NAME_LENGTH}` plus change/submit clamping to `components/player/PlayerForm.tsx`, `app/tournament/new/page.tsx` (`#tournament-name`, Save Player List modal `#list-name`, and create/save/load handlers), `components/player/PlayerListManager.tsx` (`#player-list-name` for both create and rename, CSV filename import, and player list save/load handlers), `components/player/ImportExportButtons.tsx`, and `contexts/TournamentContext.tsx` (`createTournament`, `updateTournament`), keeping UX unchanged for normal names.
  - Added E2E coverage in `tests/e2e/tournament-creation.spec.ts` and `tests/e2e/player-lists.spec.ts`.
- **Legacy hash rebasing, guest-write isolation before migration, and storage loader guards (`c0e6fff`)**:
  - Added `rebaseLegacyHashes` in `lib/sync/engine.ts` and called it from `noteLocalChanges` and `runSyncPass` (`lib/sync/coordinator.ts`) so matching pre-clamp `tracked` and `changes` hashes transition to the clamped content hash while keeping revisions and edit timestamps intact.
  - Added `lib/sync/legacy-hashes.ts` (`rebaseAccountLegacyHashes`, `preserveAccountLegacyEntries`, `preserveUnmigratedGuestEntries`) and wired collection writes across `lib/storage.ts` (`saveTournaments`, `savePlayerLists`), `contexts/TournamentContext.tsx` (`writeAccountTournaments`, `writeGuestTournaments`, `applySyncedTournaments`), and `lib/sync/local-data.ts` (`localPlayerListsFor.apply`). Account-key writes rebase matching legacy hashes before rewriting clamped records (falling back to preserving raw untouched entries if persisting sync metadata fails), so saving an unrelated list/tournament or merging a backup never stamps untouched legacy records as new edits or bumps queued offline edit timestamps.
  - Updated `migrateCollection` in `lib/sync/local-data.ts` to call `rebaseLegacyHashes` across migrated entries, rebinding both `tracked` hashes (preserving revision `version` and `createdAt`) and queued `changes` hashes so remotely deleted legacy records drop locally on the first sync pass and never re-upload.
  - Guest-key writes preserve raw untouched over-long entries still referenced by an unmigrated account's sync bookkeeping without modifying any account's sync state; if a guest edits such an entry, the clamped hash differs so the guest edit is written clamped and never mixed into the owner's account on later migration.
  - Updated `loadTournaments` and `loadPlayerLists` in `lib/storage.ts` to skip non-object and malformed entries (`isStoredRecord`) so callers such as `loadVisiblePlayerLists` and `loadVisibleTournaments` never receive `null` or non-record items.
  - Confirmed `parseJSON` in `lib/playerListIO.ts` returning `{ name, players }` matches every caller (`components/player/PlayerListManager.tsx`, `components/player/ImportExportButtons.tsx`) and `ImportedPlayerList`, with nothing depending on extra parsed properties.
  - Added regression tests across `tests/unit/sync-engine.test.ts`, `tests/unit/sync-coordinator.test.ts`, `tests/unit/backup.test.ts`, and `tests/unit/validators.test.ts`.
- **Shared-storage legacy hash alignment, migration resilience, unreadable-entry preservation, storage-access guards, and safe clamping (`cba1422`)**:
  - Kept legacy pre-clamp hashes aligned with raw stored records instead of rebasing shared sync bookkeeping ahead of storage (`lib/sync/coordinator.ts`, `lib/sync/engine.ts`, `lib/sync/legacy-hashes.ts`, `lib/sync/local-data.ts`, `lib/storage.ts`, `contexts/TournamentContext.tsx`). Removed eager `rebaseLegacyHashes` / `rebaseAccountLegacyHashes` mutations from `runSyncPass`, `noteLocalChanges`, `localPlayerListsFor.apply`, `applySyncedTournaments`, and collection saves; collection writes preserve untouched synced legacy entries verbatim (while clamping newly created, edited, upserted, or replace-restored records via `excludeIds` / `preserveLegacy: false`). This avoids alternating re-download loops and overwritten offline edits when sharing `localStorage` with an older pre-upgrade tab, as well as avoiding races with in-flight sync passes and quota failures.
  - Updated `migrateCollection` in `lib/sync/local-data.ts` to write canonical pre-clamp records (`restoreLegacyRecordNames`) into the account key for entries matched via `legacyHash` without requiring a metadata rebase write. Queued offline edits and tracked revisions stay aligned even if persisting sync metadata fails under storage quota, while readers (`load*`, `readLocal*`, UI, backup export, and sync uploads) still expose clamped names.
  - Separated typed readable-record filtering (`loadTournaments`, `loadPlayerLists`, `loadVisibleTournaments`, `loadVisiblePlayerLists`) from raw entry preservation in `lib/storage.ts` and `lib/backup.ts` (`loadVisibleEntriesForBackup`, `mergeStoredCollection`, `saveTournament`, `deleteTournament`, `savePlayerList`, `deletePlayerList`). Unreadable plain-object entries (such as future-format records without a `players` array or lists with malformed player entries) remain preserved across collection rewrites and merge restores and are included unchanged in `exportFullBackup`, while `null` and non-object entries never reach callers as typed records or throw.
  - Added guarded `window.localStorage` access (`getLocalStorage`) across `contexts/TournamentContext.tsx`, `lib/storage.ts`, `lib/sync/local-data.ts`, and `lib/sync/legacy-hashes.ts` so a `SecurityError` when `localStorage` is disabled falls back cleanly to `useLocalStorage`'s in-memory state instead of throwing before the setter runs.
  - Updated `clampName` and `normalizeNameInput` in `lib/validators.ts` to return `''` for non-string values without throwing, tightened `isStoredRecord` in `lib/storage.ts` to require plain-object players with string names (while keeping malformed raw entries preserved in storage and backups), and added defensive `p?.name` guards in `components/player/PlayerListManager.tsx` and `app/tournament/new/page.tsx`.
  - Added regression unit tests across `tests/unit/sync-coordinator.test.ts`, `tests/unit/sync-engine.test.ts`, `tests/unit/backup.test.ts`, `tests/unit/player-list-manager.test.ts`, `tests/unit/account-isolation.test.ts`, and `tests/unit/validators.test.ts`.

Verified locally on `bm-hardening-7` (in order):
- `bun run lint`: 0 errors (1 pre-existing warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck`: passed.
- `bun run test:typecheck`: passed.
- `bun test`: 315 passed, 0 failed across 19 files (up from 308; +7 new unit tests, 0 dropped).
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed.
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 108/109 passed in the full run, with 1 timeout under load on the known slow 64-player round-robin schedule test (`tests/e2e/tournament-creation.spec.ts:99`); isolated rerun passed (`1 passed`), accounting for all 109 Chromium E2E tests.

- 2026-12-16 16:15 MST: PR #20 merged into dev (9d7ce82). Codex GitHub review: no findings. CI green. Checks on dev 9d7ce82: lint 0, typechecks, 315 unit, build pass. e2e 108/109 on three full runs; the max-size round-robin test (tournament-creation.spec.ts:99) timed out. Baseline on origin/main 1b0fcfb, 3 repeats: 1.1m, 1.1m, 1.0m, all failed; dev, 3 repeats: 1.1m, 1.1m, 1.0m, all failed. Same timing on main, so pre-existing load sensitivity. No drizzle changes, no new env. Rollback target dpl_AWch1BTZbsazwLVCeViKGUsdPT1K. Opened release PR.

- 2026-12-16 17:10 MST: PR #21 "Release: dev to main" merged to main as 727aa67. Prod deploy dpl_6Qv8wEFMKarY5uAZ8mGoX8Pyis9f Ready. Smoke: www 308, apex 200, sync/shares APIs 401 signed out, /t/missing 404 with no LeetLytics requests and no backup buttons, LeetLytics POST /api/ingest 200. Rollback target dpl_AWch1BTZbsazwLVCeViKGUsdPT1K.
