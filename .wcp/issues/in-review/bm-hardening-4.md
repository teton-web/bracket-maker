---
id: bm-hardening-4
title: "Legacy pending confirmation, share/auth isolation, body-limit 413 handling, group layout indexing, local OG rendering, and backup validation"
status: in-review
priority: high
assignee: "Antigravity (agy)"
lease_expires: ""
scope: Require owner confirmation for unhashed legacy pending records during migration, move share revocation slugs out of URL paths and bind share API requests to the initiating account, return client-visible 413 responses without prematurely cancelling active request sockets, exclude analytics scripts from auth and account routes, bind new-tournament drafts and backup restore flows to the initiating account, index group layout in linear time with group consistency validation, render share preview images with local assets only, and validate all backup entries with storage schemas before writing
acceptance: Unhashed legacy pending records are not copied into account storage or uploaded without owner confirmation; failed share revocations omit slugs from URL paths and analytics telemetry while reporting UI failure; share requests reject mismatched accounts with 403 before tournament lookup and discard stale client responses; oversized chunked requests receive client-visible 413 responses; direct and client-side visits to auth and account routes run without analytics scripts; account switches discard open new-tournament drafts and pending backup selections/modals without writing to the new scope; group layout performs linear match and player visits and inconsistent stored groups fail closed; share preview images render unsupported scripts locally with no external requests or name logging; malformed backup entries are rejected in both restore modes leaving existing storage intact
files:
  - .wcp/issues/open/bm-hardening-2-follow-ups.md
  - lib/sync/engine.ts
  - lib/sync/meta.ts
  - lib/sync/local-data.ts
  - lib/sync/coordinator.ts
  - components/sync/SyncProvider.tsx
  - lib/share/slug.ts
  - lib/share/handlers.ts
  - app/api/shares/route.ts
  - app/api/shares/[slug]/route.ts
  - components/share/ShareButton.tsx
  - lib/http/body-limit.ts
  - lib/auth/route-handler.ts
  - lib/share/privacy.ts
  - lib/share/leetlytics-guard.ts
  - components/layout/AppAnalytics.tsx
  - app/tournament/new/page.tsx
  - components/layout/Header.tsx
  - components/backup/BackupRestoreModal.tsx
  - lib/bracket-layout.ts
  - components/bracket/GroupKnockoutView.tsx
  - lib/bracket.ts
  - lib/validators.ts
  - contexts/TournamentContext.tsx
  - components/match/MatchOverrideModal.tsx
  - app/tournament/[id]/page.tsx
  - lib/share/og-image.tsx
  - lib/backup.ts
  - tests/unit/sync-engine.test.ts
  - tests/unit/sync-coordinator.test.ts
  - tests/unit/sync-provider.test.ts
  - tests/unit/share.test.ts
  - tests/unit/store-errors.test.ts
  - tests/unit/http-guards.test.ts
  - tests/unit/bracket-layout.test.ts
  - tests/unit/validators.test.ts
  - tests/unit/backup.test.ts
  - tests/unit/account-isolation.test.ts
  - tests/e2e/share.spec.ts
  - tests/e2e/auth-pages.spec.ts
  - tests/e2e/sync.spec.ts
  - tests/e2e/data.spec.ts
created: "2026-12-07T16:55:00Z"
commit: "bd4d301"
reason: ""
teton_key: ""
teton_task_id: ""
---

Completed on local branch `bm-hardening-4` (commits `783b167`, `da8fd0b`, `e94defd`, `5061ed2`, `bd4d301`):

- **Legacy pending confirmation (`783b167`)**: Updated `lib/sync/local-data.ts`, `lib/sync/meta.ts`, `lib/sync/engine.ts`, `lib/sync/coordinator.ts`, and `components/sync/SyncProvider.tsx` so unhashed legacy pending entries are kept in guest storage and queued under `legacyPending` for explicit owner confirmation instead of being copied or uploaded silently during migration. Hash-matched legacy records continue to migrate automatically.
- **Share revocation body, share account binding, auth-route analytics exclusion, and local OG rendering (`da8fd0b`)**:
  - Added `DELETE /api/shares` (`app/api/shares/route.ts`, `lib/share/handlers.ts`) reading `{ slug }` from the JSON request body and updated `components/share/ShareButton.tsx` to use it so share slugs stay out of request URLs and fetch telemetry while keeping failure reporting intact.
  - Bound `GET`/`POST`/`DELETE` share requests to the initiating account via `x-share-user` (`lib/share/slug.ts`, `lib/share/handlers.ts`, `app/api/shares/[slug]/route.ts`), rejecting mismatches with `403 { error: 'user-mismatch' }` before store lookup, and scoped/aborted in-flight client share requests across account switches (`components/share/ShareButton.tsx`).
  - Excluded `/auth`, `/auth/*`, `/account`, and `/account/*` from analytics loading, route reporting, and client-side navigation (`lib/share/privacy.ts`, `lib/share/leetlytics-guard.ts`, `components/layout/AppAnalytics.tsx`), forcing clean document navigation on client transitions into excluded paths. Remote script self-hosting / SRI remains deferred.
  - Normalized dynamic text in `lib/share/og-image.tsx` (`sanitizeOgText`) to bundled printable ASCII with bounded local fallbacks so share preview images render with local assets only and without external font requests or dynamic-name logging.
- **Client-visible 413 responses (`e94defd`)**: Stopped reading over-limit request streams in `lib/http/body-limit.ts` and `lib/auth/route-handler.ts` without calling `.cancel()` before sending the response, so Node HTTP servers flush `413 { error: 'too-large' }` cleanly to the client on chunked and declared-length requests.
- **Account-bound drafts and backup restore validation (`5061ed2`)**:
  - Bound `/tournament/new` roster drafts (`app/tournament/new/page.tsx`) and Header/Modal backup selection and confirmation (`components/layout/Header.tsx`, `components/backup/BackupRestoreModal.tsx`) to the initiating account, discarding state on account changes so writes never cross scopes.
  - Validated all backup metadata, dates, tournaments, and player lists against storage schemas (`validateTournament`, `validatePlayerList`) in `lib/backup.ts` (`parseBackupFile` and `restoreBackup`) before writing either collection in both replace and merge modes.
- **Linear group layout and group validation (`bd4d301`)**:
  - Indexed group matches and players in a single pass in `lib/bracket-layout.ts`, `components/bracket/GroupKnockoutView.tsx`, and `lib/bracket.ts`.
  - Validated `groupCount <= MAX_GROUP_COUNT`, non-empty group IDs, known player references, disjoint player group membership, non-self pairings, and valid winners in `lib/validators.ts` and `lib/bracket.ts`, and aligned the player-swap override UI (`contexts/TournamentContext.tsx`, `components/match/MatchOverrideModal.tsx`, `app/tournament/[id]/page.tsx`) with group membership boundaries.
- **Follow-ups queue**: Updated `.wcp/issues/open/bm-hardening-2-follow-ups.md` to mark items 2 and 3 done in PR #13 (`35fd257`) while keeping item 1 open.

Verified locally on `bm-hardening-4`:
- `bun run lint`: 0 errors (1 pre-existing warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck`: passed.
- `bun run test:typecheck`: passed.
- `bun test`: 273 passed, 0 failed across 19 files (baseline 262; +11 new unit tests, 0 dropped).
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed.
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 106 passed, 0 failed (baseline 101; +5 new E2E tests, 0 flakes).

- 2026-12-07 10:45 MST: local checks confirmed on 48799ae (lint 0, typechecks, 273 unit, build, 106 e2e). Pushing and opening PR into dev.
- 2026-12-07 10:50 MST: PR #14 review round 1 fix in `lib/sync/engine.ts` (`mergeConcurrentNotes` preserves removal of `legacyPending` from current notes without retaining removed fields from `result`) with unit tests in `tests/unit/sync-engine.test.ts` and `tests/unit/sync-coordinator.test.ts`.

- 2026-12-07 11:05 MST: PR #14 merged into dev (2668fc4). Codex round 2 clean after P2 fix cf83317.

- 2026-12-07 16:30 MST: release dev->main started (David t20u). Rollback target dpl_EhRXRyLtmWFB4BLBh96yetZdUxyV (main 3555fcb). dev at 3c84f6b, no migrations, no new env. Full local checks pass: lint 0 err, typechecks, 276 unit, build, 106/106 e2e.

- 2026-12-07 16:30 MST: PR #15 "Release: dev to main" merged to main as 636d9b7. Prod deploy dpl_6qdVZxieVt7yhHB1dE6EaGk1nBJA Ready. Smoke: www 308 to apex, apex 200, sync/shares APIs 401 signed out, /t/missing 404 without LeetLytics, ingest POST 200. Rollback target dpl_EhRXRyLtmWFB4BLBh96yetZdUxyV.
