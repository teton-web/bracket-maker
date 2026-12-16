---
id: bm-hardening-5
title: "Sync body-size alignment, declined legacy record isolation, account-scoped form and file picker, duplicate group-player validation, bounded OG title normalization, and rejected cloud record recovery"
status: in-review
priority: high
assignee: "Antigravity (agy)"
lease_expires: ""
scope: Align the sync request body limit with worst-case serialized sizes of the largest allowed tournaments across all formats, preserve owner-specific markers when declining legacy pending imports so other accounts cannot see or import them, key the new-tournament PlayerForm by account and require an active matching initiator in Header backup file selection, reject duplicate player ids assigned to different groups in tournament validation and share reads, slice OG image text to a bounded surrogate-safe prefix before Unicode normalization, and track rejected cloud revisions with a needs-attention sync state so unchanged incompatible cloud records are not re-fetched every pass
acceptance: Largest allowed fully scored tournaments with UUID ids and max-length names serialize under MAX_SYNC_BODY_BYTES (< 4,000,000 bytes) and succeed via putRecord with 200; declining legacy pending tournaments or player lists hides them from other accounts' visibility and import offers while keeping unrelated guest records eligible; switching accounts clears unsubmitted new-tournament PlayerForm input and discards selections from an earlier account's open backup file picker or missing initiator; two roster entries assigning one player id to different groups fail closed in validateTournament and loadSharedTournament; OG image sanitization bounds input code units before NFKD normalization while retaining display truncation and valid PNG output; repeated sync passes over an unchanged rejected cloud revision fetch it once, surface needs-attention recovery state, retry when revision or reader version changes, and keep syncing valid sibling records
files:
  - lib/sync/types.ts
  - lib/validators.ts
  - lib/sync/engine.ts
  - lib/sync/meta.ts
  - lib/sync/coordinator.ts
  - lib/sync/runner.ts
  - lib/backup.ts
  - lib/storage.ts
  - components/sync/SyncProvider.tsx
  - components/sync/SyncStatusBadge.tsx
  - app/tournament/new/page.tsx
  - components/layout/Header.tsx
  - lib/share/og-image.tsx
  - tests/unit/sync-server.test.ts
  - tests/unit/http-guards.test.ts
  - tests/unit/sync-coordinator.test.ts
  - tests/unit/sync-engine.test.ts
  - tests/unit/sync-provider.test.ts
  - tests/unit/account-isolation.test.ts
  - tests/unit/validators.test.ts
  - tests/unit/share.test.ts
  - tests/e2e/data.spec.ts
  - tests/e2e/sync.spec.ts
created: "2026-12-08T00:05:00Z"
commit: "0c97cfd"
reason: ""
teton_key: ""
teton_task_id: ""
---

Completed on local branch `bm-hardening-5` (commits `94f077b`, `ad563f2`, `f19dcba`, `0c97cfd`):

- **Sync body limit alignment (`94f077b`)**:
  - Measured worst-case UTF-8 serialized `PUT` envelope (`{ data, base, editedAt }`) sizes across every tournament format using 36-char UUID tournament/player ids, 200-char (`MAX_SYNC_NAME_LENGTH`) tournament and player names, fully scored/completed matches, and all optional fields set:
    - Single elimination (1,024 players, 1,023 matches): ~666 KB (ASCII)
    - Double elimination (1,024 players, 2,047 matches): ~992 KB (ASCII)
    - Round robin (64 players, 2,016 matches): ~829 KB (ASCII)
    - Swiss fixed rounds (1,024 players, 10 rounds, 5,120 matches): ~2.33 MB (ASCII) / ~2.74 MB (3-byte UTF-8 names)
    - Swiss qualification (570 players, worst projected 5,930 matches, `winsToQualify=10, qualifyingPlayers=8`): ~2.54 MB (ASCII); real generator run ~1.49 MB
    - Group + knockout (4 groups, 2 advancing, single-elimination: 220 players, 5,947 matches): ~2.56 MB (ASCII)
    - Group + knockout (worst allowed: 8 groups, 4 advancing, single-elimination: 313 players, 5,998 matches): ~2.61 MB (ASCII) / ~2.73 MB (3-byte UTF-8 names)
    - Player list (1,024 players): ~220 KB (ASCII)
  - Raised `MAX_SYNC_BODY_BYTES` in `lib/sync/types.ts` from `2_000_000` to `3_500_000` bytes, retaining all per-format player/match capacity with ~890 KB ASCII (~750 KB multi-byte UTF-8) margin while staying 500 KB below 4,000,000 bytes and 1.0 MB below Vercel's 4.5 MB limit. Streaming byte checks and O(1) collection-count pre-checks remain unchanged.
  - Added a unit test in `tests/unit/sync-server.test.ts` generating the largest allowed tournament for every format with UUID ids and max-length names, fully scoring every match, asserting serialized size under `MAX_SYNC_BODY_BYTES`, and confirming `putRecord` succeeds with `200`.
- **Declined legacy ownership and rejected cloud revision recovery (`ad563f2`)**:
  - Added owner-specific `legacyDeclined?: string[]` tracking in `lib/sync/engine.ts`, `lib/sync/meta.ts`, `lib/sync/coordinator.ts`, `lib/backup.ts`, and `lib/storage.ts`. Choosing "Keep on this device" records declined `legacyPending` ids under `legacyDeclined` (leaving unrelated guest records in `localOnly` only), and `idsOwnedByOtherUsers`, `hiddenGuestIdsForUser`, `contentHeldByOtherUsers`, and import selection consult `legacyDeclined` so other accounts can neither see nor import either record type while unrelated guest records remain eligible.
  - Added `SYNC_READER_VERSION` and `rejected?: Record<string, RejectedRemote>` tracking in `lib/sync/engine.ts`, `lib/sync/meta.ts`, `lib/sync/runner.ts`, `lib/sync/coordinator.ts`, `components/sync/SyncProvider.tsx`, and `components/sync/SyncStatusBadge.tsx`. Cloud records rejected by the local reader are recorded by `(id, version, createdAt, readerVersion)`, skipped on subsequent passes until the server revision or reader version changes (or the row is removed), and surfaced as a `needs-attention` recovery status instead of plain `synced` while valid sibling records continue syncing.
- **Account-scoped PlayerForm and Header backup file picker (`f19dcba`)**:
  - Keyed `<PlayerForm>` by account scope in `app/tournament/new/page.tsx` and guarded `handleAddPlayer` on `hasDraftAccountMismatch()`, clearing unsubmitted player input on account switches.
  - Updated `components/layout/Header.tsx` so `handleImportClick` records `{ ownerId, epoch }` and `handleFileSelect` discards any selection whose initiator is missing or differs from the active account or session epoch.
  - Added unit tests in `tests/unit/account-isolation.test.ts` and updated/expanded E2E tests in `tests/e2e/data.spec.ts` and `tests/e2e/sync.spec.ts`.
- **Duplicate player group assignment check and bounded OG prefix (`0c97cfd`)**:
  - Updated `lib/validators.ts` to fail closed when two roster entries assign the same player id to different groups in `group-knockout` tournaments, verified in both `tests/unit/validators.test.ts` and `tests/unit/share.test.ts` (`loadSharedTournament` and `renderShareImage`).
  - Updated `lib/share/og-image.tsx` (`MAX_OG_INPUT_CODE_UNITS = 256`, `sliceSurrogateSafe`) to slice a bounded surrogate-safe prefix before `.normalize('NFKD')` and replace passes while retaining the 80-char display cap, verified with `String.prototype.normalize` instrumentation in `tests/unit/share.test.ts`.

Verified locally on `bm-hardening-5` (in order):
- `bun run lint`: 0 errors (1 pre-existing warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck`: passed.
- `bun run test:typecheck`: passed.
- `bun test`: 286 passed, 0 failed across 19 files (baseline 276; +10 new unit tests, 0 dropped).
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed.
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 106 passed, 0 failed (baseline 106; 0 flakes).

- 2026-12-07 17:50 MST: local checks pass on 489d53a (lint 0, typechecks, 286 unit, build, 106 e2e). Pushing and opening PR into dev.

- 2026-12-07 18:05 MST: PR #16 merged into dev (49752cd). Codex: no findings. CI green. Old agy pids 1444910/2211949 are long-lived processes (days old), not this round. Rerunning full local checks on dev before release.

- 2026-12-07 18:20 MST: full local checks on dev 49752cd pass (lint 0, typechecks, 286 unit, build, 106/106 e2e). No drizzle/ changes, no new env. Rollback target dpl_6qdVZxieVt7yhHB1dE6EaGk1nBJA. Opening release PR dev->main.

- 2026-12-07 18:15 MST: PR #17 "Release: dev to main" merged to main as 300f565. Prod deploy dpl_72HPpqbGYxAmRP9RGCBDKT1HMw39 Ready. Smoke: www 308, apex 200, sync/shares APIs 401 signed out, /t/missing 404 no LeetLytics, ingest POST 200. Rollback target dpl_6qdVZxieVt7yhHB1dE6EaGk1nBJA.
