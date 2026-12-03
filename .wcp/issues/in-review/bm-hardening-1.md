---
id: bm-hardening-1
title: "Server-side validation, session lookup, error handling and request guards"
status: in-review
priority: high
assignee: "agy"
lease_expires: ""
scope: bound match rounds by format and player count with fail-closed share loading and sparse bracket layout grouping; use authoritative session lookup for sync and share APIs; catch and sanitize database errors at the store boundary; enforce streaming request body byte limits on auth, share and sync routes; validate Origin and JSON Content-Type on share creation
acceptance: out-of-range match rounds rejected on sync and 404 on shared links and OG images; layouts group present matches while valid brackets render identically; session lookup disables cookie cache; database errors log operation name and safe code only and return generic 500 or 503 JSON; streaming bodies over route limits return 413 without calling upstream auth or database; share creation enforces same-origin and application/json; lint, typecheck, test:typecheck, unit tests, build and Chromium e2e pass
files:
  - lib/validators.ts
  - lib/bracket-layout.ts
  - lib/bracket.ts
  - lib/standings.ts
  - components/bracket/WinnersBracket.tsx
  - components/bracket/LosersBracket.tsx
  - lib/sync/session.ts
  - lib/db/errors.ts
  - lib/sync/drizzle-store.ts
  - lib/share/drizzle-store.ts
  - lib/http/body-limit.ts
  - lib/http/request-origin.ts
  - lib/auth/route-handler.ts
  - app/api/auth/[...path]/route.ts
  - lib/sync/handlers.ts
  - lib/share/handlers.ts
  - lib/share/server.ts
  - lib/share/og-image.tsx
  - tests/unit/validators.test.ts
  - tests/unit/bracket-layout.test.ts
  - tests/unit/sync-server.test.ts
  - tests/unit/share.test.ts
  - tests/unit/auth.test.ts
  - tests/unit/store-errors.test.ts
  - tests/unit/http-guards.test.ts
commit: "4d7e039"
reason: ""
---

Server-side reliability and validation improvements on local branch `bm-hardening-1`.

- Match round bounds in `lib/validators.ts` derived from tournament format and player count, plus a hard upper cap; fail-closed share resolution and OG image rendering for unreadable stored tournaments; sparse round grouping in bracket layout builders.
- Authoritative session lookup in `lib/sync/session.ts` with cookie caching disabled for sync and share API handlers.
- Store-boundary database error handling in `lib/db/errors.ts`, `lib/sync/drizzle-store.ts`, and `lib/share/drizzle-store.ts` logging only the operation name and a safe error code, with generic 500/503 JSON responses.
- Streaming byte-limit enforcement in `lib/http/body-limit.ts` applied to auth proxy, share creation, and sync writes before parsing or forwarding.
- Origin and `application/json` `Content-Type` validation on share creation (`POST /api/shares`).

Verified locally on `bm-hardening-1` (not pushed):
- `bun run lint`: 0 errors (1 preexisting warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck` and `bun run test:typecheck`: passed.
- `bun test`: 191/191 passed across 13 unit test files (162 baseline + 29 new).
- `bun run build` (unset DB and auth env): passed; `/api/auth/[...path]`, `/api/shares*`, `/api/sync*`, and `/t/[slug]*` remain dynamic.
- `DATABASE_URL="" bun run test --project=chromium --workers=2`: 89/89 passed.
