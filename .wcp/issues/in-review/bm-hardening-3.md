---
id: bm-hardening-3
title: "Align Swiss and round-robin round limits and add sync validation collection limits"
status: in-review
priority: high
assignee: "Antigravity (agy)"
lease_expires: ""
scope: Tighten fixed-round Swiss validation to reachable rounds while preserving already-progressed legacy Swiss events, align round-robin creation and generation with persisted round and sync limits while keeping legacy larger schedules readable, and enforce per-collection and total item count limits plus bounded error collection before nested element parsing or store access
acceptance: Fixed-round Swiss rejects unreachable rounds while already-progressed legacy Swiss events above the shared cap remain readable without rewriting their configured round count; max-size round-robin created through the app validates, syncs, and shares while creation and generation reject over-limit rosters and legacy larger schedules remain readable; over-count sync payloads under 2 MB are rejected with 413 before element validation or store access, validation error collection stops on the first issue, and the largest supported tournaments still sync
files:
  - lib/validators.ts
  - lib/bracket.ts
  - lib/storage.ts
  - lib/backup.ts
  - lib/sync/handlers.ts
  - lib/sync/engine.ts
  - lib/sync/runner.ts
  - lib/sync/local-data.ts
  - lib/sync/coordinator.ts
  - contexts/TournamentContext.tsx
  - app/tournament/new/page.tsx
  - components/player/PlayerForm.tsx
  - components/player/PlayerListManager.tsx
  - components/player/ImportExportButtons.tsx
  - components/sync/SyncProvider.tsx
  - tests/unit/validators.test.ts
  - tests/unit/bracket.test.ts
  - tests/unit/sync-server.test.ts
  - tests/unit/sync-engine.test.ts
  - tests/unit/player-list-manager.test.ts
  - tests/unit/share.test.ts
  - tests/e2e/tournament-creation.spec.ts
  - tests/e2e/player-lists.spec.ts
created: "2026-12-07T15:15:00Z"
commit: "3adb3f6"
reason: ""
teton_key: ""
teton_task_id: ""
---

Completed on local branch `bm-hardening-3` (commit `3adb3f6`):

- **Fixed-round Swiss round limits**: Added `getSwissFixedMaxRounds` in `lib/validators.ts` (shared with `contexts/TournamentContext.tsx` and `lib/bracket.ts`) so fixed-round Swiss validation enforces the exact progression bound (`formatConfig.numberOfRounds` when set, otherwise `ceil(log2(max(2, playerCount)))`) and checks `match.round <= currentSwissRound`. Previously saved Swiss events that have already progressed past `MAX_SWISS_CONFIGURED_ROUNDS` (10) remain readable via `validateTournament` / `partitionTournaments` / `loadSharedTournament` and keep their configured round count untouched in `sanitizeTournamentFormatConfig` during updates; unprogressed records still clamp to 10, and strict writes reject configured counts above 10.
- **Round-robin creation, generation, and legacy readability**: Aligned creation (`app/tournament/new/page.tsx`), draft start (`contexts/TournamentContext.tsx`), and generation (`lib/bracket.ts`) to `MAX_ROUND_ROBIN_PLAYERS = 64` (63 rounds, 2,016 matches, ~750 KB JSON, within `MAX_MATCH_ROUND = 256` and `MAX_SYNC_BODY_BYTES = 2_000_000`) so max-size schedules created in the app validate, sync, and share. Previously saved larger schedules (including legacy 257-player / round-257 schedules up to `MAX_LEGACY_ROUND_ROBIN_PLAYERS = 512`) remain readable through `validateTournament` / `partitionTournaments` / `loadSharedTournament`.
- **Collection validation limits and bounded error collection**:
  - Caps chosen (all verified under `MAX_SYNC_BODY_BYTES = 2_000_000`):
    - `MAX_TOURNAMENT_PLAYERS = 1024`
    - `MAX_TOURNAMENT_MATCHES = 6000`
    - `MAX_TOURNAMENT_TOTAL_ITEMS = 6500` (combined `players.length + matches.length`)
    - `MAX_PLAYER_LIST_PLAYERS = 1024`
    - `MAX_ROUND_ROBIN_PLAYERS = 64` (new round-robin schedules)
  - Comfortably accommodates the largest supported records under 2 MB: 1,024-player Double Elimination (2,047 matches, ~700 KB), 64-player completed Round Robin (2,016 matches, ~747 KB), 1,024-player 10-round Swiss (5,120 matches, 6,144 total items, ~1.94 MB), and 1,024-player PlayerList (~23 KB).
  - Enforced O(1) collection-count pre-checks (`checkSyncCollectionCounts`, `checkTournamentCollectionCounts`, `checkPlayerListCollectionCounts`) before nested element parsing or store access (`413 { error: 'too-large' }` on `putRecord`), replaced Zod's full-array traversal with `boundedArray` (checks length first, stops on the first invalid element), and made `superRefine` exit on the first issue.
  - Note on share creation (`lib/share/handlers.ts`): `POST /api/shares` only validates `{ tournamentId }` within `MAX_SHARE_BODY_BYTES = 4_096` and does not parse tournament/player-list collections; share reads (`lib/share/server.ts`) validate through `validateTournament`, inheriting the count pre-check and fail-fast element parsing.

Verified locally on `bm-hardening-3`:
- `bun run lint`: 0 errors (1 pre-existing warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck`: passed.
- `bun run test:typecheck`: passed.
- `bun test`: 255 passed, 0 failed (baseline 245; +10 new unit tests).
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed.
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 99 passed, 0 failed (baseline 98; +1 new E2E test).

- 2026-12-07 09:10 MST: pushed bm-hardening-3, opened PR #13 into dev; waiting on review.

- 2026-12-07 09:15 MST: Codex round 1 on PR #13: 2 P1 + 1 P2 (group-knockout size, legacy format inference, oversized player-list edit); agy fixing.

- 2026-12-07 09:40 MST: PR #13 round 1 fixes committed on `bm-hardening-3` (`3a67df8`): added projected schedule-size validation across every format in creation, draft start, progression, and bracket generation; added O(1) legacy no-format round-robin detection before collection-count pre-checks; enforced `MAX_PLAYER_LIST_PLAYERS` in player-list editor/add/import/save flows and preserved invalid/oversized local records in sync without overwriting them. Verified: lint 0 errors, typecheck + test:typecheck passed, unit 262 passed (0 failed), build passed without DB/auth env, Chromium E2E 100/101 + 6/6 on `tests/e2e/player-lists.spec.ts` rerun (all 101 passing).

- 2026-12-07 09:55 MST: PR #13 merged into dev (35fd257). Codex round 2 clean.
