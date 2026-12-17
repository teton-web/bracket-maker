---
id: bm-hardening-6
title: "Preserve declined legacy ownership across backup restore, hide backup controls on share paths, retain rejected cloud revisions on meta save failure, and avoid quadratic rejected bookkeeping"
status: in-review
priority: high
assignee: "Antigravity (agy)"
lease_expires: ""
scope: Keep legacyDeclined ownership markers intact during signed-in backup restores while still syncing restored copies, recognise unambiguously declined older-build legacy records stored only in localOnly when importChoice is imported, hide backup export and import controls in Header on /t/* share paths, retain rejected cloud revisions in session memory keyed by user when sync metadata persistence fails, and accumulate rejected cloud revisions in a pass-owned Map in syncCollection so per-pass bookkeeping stays linear
acceptance: Restoring a backup (merge or replace) containing an id in legacyDeclined keeps the owner marker intact so deleting the restored account copy and syncing never makes the guest original visible or importable by another account while normal restore sync behaviour is preserved; older-build declines recorded only in localOnly under importChoice === 'imported' are treated as owned by the declining account while unrelated ordinary guest records remain eligible; /t/* share paths omit backup export and import controls while / keeps them; failing to persist sync metadata keeps rejected cloud revisions in session memory per user so an unchanged over-cap cloud roster is fetched once across repeated passes while valid siblings still sync; rejected bookkeeping in syncCollection runs in linear time with identical behaviour
files:
  - lib/backup.ts
  - lib/sync/meta.ts
  - lib/sync/coordinator.ts
  - lib/sync/runner.ts
  - components/layout/Header.tsx
  - tests/unit/backup.test.ts
  - tests/unit/sync-coordinator.test.ts
  - tests/unit/sync-engine.test.ts
  - tests/unit/account-isolation.test.ts
  - tests/e2e/share.spec.ts
created: "2026-12-16T14:35:00Z"
commit: "bd0c6b9"
reason: ""
teton_key: ""
teton_task_id: ""
---

Completed on local branch `bm-hardening-6` (commits `12349dd`, `6173504`, `bd0c6b9`):

- **Hide backup controls on share paths (`12349dd`)**:
  - Updated `components/layout/Header.tsx` to check `isSharePath(usePathname())` and omit the desktop/mobile Export backup and Import backup buttons, hidden `.json` file input, and `BackupRestoreModal` on `/t` and `/t/*` share paths while guarding the handlers defensively and leaving normal pages unchanged.
  - Added unit coverage in `tests/unit/account-isolation.test.ts` and E2E coverage in `tests/e2e/share.spec.ts` verifying backup export/import controls are omitted on `/t/missing` and `/t/<slug>` and remain rendered on `/`.
- **Linear rejected cloud revision bookkeeping (`6173504`)**:
  - Updated `lib/sync/runner.ts` (`syncCollection`) to accumulate rejected server revisions in a pass-owned `Map<string, RejectedRemote>` instead of spreading `state.rejected` on every rejection, deletion, or track call, writing `state.rejected` back once at pass exit (including on mid-loop cancellation).
  - Added unit coverage in `tests/unit/sync-engine.test.ts` verifying accumulation of many rejected cloud records in a single pass alongside pruning of deleted, 404, and recovered entries.
- **Declined legacy ownership across backup restore, older-build declines, and session-scoped rejected revision fallback (`bd0c6b9`)**:
  - Updated `lib/backup.ts` (`recordRestoredChanges`) to keep `legacyDeclined` intact during both merge and replace restores and to promote any restored `localOnly` ids recorded under `importChoice === 'imported'` into `legacyDeclined` before removing them from `localOnly`. Updated `lib/sync/coordinator.ts` (`recordLocalChange` and `runSyncPass` `shouldUpload`) so restored copies in the dedicated account working copy (or `pending`) continue syncing normally while `legacyDeclined` preserves ownership of the guest original even after the restored account copy is deleted.
  - Updated `lib/sync/meta.ts` (`idsOwnedByOtherUsers`, `hiddenGuestIdsForUser`, `contentHeldByOtherUsers`) to also treat `localOnly` entries from another account with `importChoice === 'imported'` as owned by that account.
  - **Tradeoff note on older-build declines (`2668fc4`..`300f565`)**: Builds in that window recorded declined legacy pending ids only in `localOnly` (before `legacyDeclined` existed). When another account has `importChoice === 'imported'`, ordinary guest records never enter `localOnly` (both historically and currently, `importChoice` never changes from `'declined'` to `'imported'`, `applyRememberedChoice` only runs for `'declined'`, and `importCandidateIds` returns only `legacyPending` ids once `importChoice !== null`), so every `localOnly` entry under `importChoice === 'imported'` is unambiguously an older-build declined legacy record and can be excluded from other accounts with zero false positives. When `importChoice === 'declined'`, `localOnly` stores bare record ids for both ordinary declined guest records and any older-build legacy declines with no per-id origin metadata in `SyncMeta` or guest storage; treating all `localOnly` entries under `importChoice === 'declined'` as owned would hide unrelated ordinary guest records from other accounts on the same browser, so we keep those entries eligible for other accounts as the safer option.
  - Updated `lib/sync/coordinator.ts` (`load` / `save`) with a `WeakMap<MetaStorage, Map<string, ...>>` in-memory session fallback for rejected cloud revisions when `saveSyncMeta` throws (e.g. storage quota). Cached rejected revisions are keyed by storage instance and user id, merged into loaded state on subsequent passes, updated when subsequent passes fail to save, and cleared as soon as normal persistence succeeds.
  - Added unit regression tests in `tests/unit/backup.test.ts` (merge and replace restore + delete + sync, both deleting before and after sync, plus restoring over an earlier-build `localOnly` decline) and `tests/unit/sync-coordinator.test.ts` (older-build `localOnly` decline under `importChoice === 'imported'` vs ordinary guest record under `importChoice === 'declined'`, and throwing `setItem` for sync metadata across 3 passes with an over-cap cloud roster and valid siblings).

Verified locally on `bm-hardening-6` (in order):
- `bun run lint`: 0 errors (1 pre-existing warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck`: passed.
- `bun run test:typecheck`: passed.
- `bun test`: 292 passed, 0 failed across 19 files (baseline 286; +6 new unit tests, 0 dropped).
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed.
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 107 passed, 0 failed (baseline 106; +1 new E2E test, 0 flakes).

- 2026-12-16 08:10 MST: independent full checks on 8a66384 pass (lint 0, typechecks, 292 unit, build, 107 e2e). Pushing and opening PR into dev.

- 2026-12-16 08:25 MST: PR #18 merged into dev (c3f6539). Codex: no findings. CI green. Rerunning full checks on dev before release.

- 2026-12-16 08:55 MST: full checks on dev c3f6539: lint 0, typechecks, 292 unit, build pass. e2e first run 106/107 (auth-pages.spec.ts:4 timed out while header showed Loading account); auth-pages rerun 8/8; full e2e rerun 107/107. No drizzle changes, no new env. Rollback target dpl_72HPpqbGYxAmRP9RGCBDKT1HMw39. Opening release PR.

- 2026-12-16 08:52 MST: PR #19 "Release: dev to main" merged to main as 1b0fcfb. Prod deploy dpl_AWch1BTZbsazwLVCeViKGUsdPT1K Ready. Smoke: www 308, apex 200, sync/shares APIs 401 signed out, /t/missing 404 no LeetLytics and no backup buttons. Rollback target dpl_72HPpqbGYxAmRP9RGCBDKT1HMw39.
