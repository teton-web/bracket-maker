---
id: bm-8
title: "Phase 2: Cloud sync of tournaments and player lists (Neon Postgres)"
status: in-progress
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
commit: ""
reason: ""
---

Store signed-in users' tournaments and player lists in Neon Postgres. Teton BM-8. Plan: BM-5. Depends on Phase 1 (BM-7).
