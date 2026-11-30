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
commit: "c8cfc5029310c2168da1a3ace98f192c994b45f7"
reason: ""
---

Store signed-in users' tournaments and player lists in Neon Postgres. Teton BM-8. Plan: BM-5. Depends on Phase 1 (BM-7).

Done on local `dev`, not pushed. Commits: a07b775 (feature), 423ddce and c8cfc50 (Codex review fixes, on top; existing commits not rewritten).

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
