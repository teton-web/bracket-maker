---
id: bm-hardening-2
title: "Sync isolation, share privacy, CSV serialization, image allowlist, and framing headers"
status: in-review
priority: high
assignee: "Antigravity (agy)"
lease_expires: ""
scope: Separate guest and per-account localStorage working copies, bind pending records and edits to their creator, suppress share-route analytics and referrer headers, add a shared CSV serializer for both exporters, allowlist local static assets for Next image optimization, and set CSP frame-ancestors headers
acceptance: Guest edits leave owner cloud records intact after sign-in; switching accounts before first upload keeps pending records with their creator; direct and client-side visits to share routes emit no analytics event or referrer containing the slug; both CSV exporters escape delimiters, quotes, line breaks, and formula-like text; image optimizer rejects share preview paths while serving static logos; framing headers block cross-origin embedding without affecting top-level use
files:
  - next.config.ts
  - app/layout.tsx
  - app/t/layout.tsx
  - app/tournament/new/page.tsx
  - components/auth/AccountMenu.tsx
  - components/backup/BackupRestoreModal.tsx
  - components/layout/AppAnalytics.tsx
  - components/layout/Header.tsx
  - components/player/PlayerListManager.tsx
  - components/sync/SyncProvider.tsx
  - contexts/TournamentContext.tsx
  - hooks/useLocalStorage.ts
  - lib/backup.ts
  - lib/csv.ts
  - lib/exportTournament.ts
  - lib/playerListIO.ts
  - lib/share/privacy.ts
  - lib/storage.ts
  - lib/sync/coordinator.ts
  - lib/sync/engine.ts
  - lib/sync/local-data.ts
  - lib/sync/meta.ts
  - lib/sync/runner.ts
  - tests/unit/config.test.ts
  - tests/unit/csv.test.ts
  - tests/unit/share.test.ts
  - tests/unit/sync-coordinator.test.ts
  - tests/unit/sync-engine.test.ts
  - tests/e2e/share.spec.ts
  - tests/e2e/sync.spec.ts
  - tests/fixtures/auth-mocks.ts
commit: "954ce44"
reason: ""
---

Completed on local branch `bm-hardening-2` (commits `9653cc6`, `a404fd8`, `7484184`, `954ce44`):

- **Guest and pending sync isolation (`9653cc6`)**: Separate guest working copies (`bracket-maker-tournaments`, `bracket-maker-player-lists`) from per-account working copies (`bracket-maker-*:<userId>`), bind pending records to their creator from creation, include `pending` and `changes` in foreign-account ownership checks, and require recorded signed-in edit notes before uploading changes to tracked records. Includes legacy single-key migration that skips guest-modified copies.
- **Share-route analytics and referrer handling (`a404fd8`, `954ce44`)**: Replaced raw `<Analytics />` with `<AppAnalytics />` (skipping script load on share routes, disabling auto-tracking, gating route/path, and filtering `/t` paths in `beforeSend`), added `app/t/layout.tsx` (`referrer: 'no-referrer'`), skipped session checks on share paths in `SyncProvider`, `TournamentProvider`, and `AccountMenu`, and configured `Referrer-Policy: no-referrer` on `/t/:path*` with `Referrer-Policy: strict-origin` elsewhere.
- **Shared CSV serializer (`7484184`)**: Added `lib/csv.ts` and wired both `lib/playerListIO.ts` and `lib/exportTournament.ts` to escape delimiters, quotes, and line breaks per RFC 4180 and prefix formula-like leading text with `'` so cells remain literal. Updated `parseCSV` to parse quoted RFC 4180 cells.
- **Image optimizer allowlist and framing headers (`954ce44`)**: Configured `images.localPatterns` in `next.config.ts` to allowlist only the static assets in `public/` (rejecting share preview paths with 400), set `Cache-Control: no-store` on `/t/:path*`, and set `Content-Security-Policy: frame-ancestors 'none'` and `X-Frame-Options: DENY` globally.

Verified locally on `bm-hardening-2`:
- `bun run lint`: 0 errors (1 pre-existing warning in `AccountMenu.tsx`).
- `bun run typecheck` and `bun run test:typecheck`: passed.
- `bun test`: 179 passed, 0 failed (baseline 162; +17 new unit tests).
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed.
- `next start` live check: confirmed framing headers, `Referrer-Policy` (`strict-origin` on `/`, `no-referrer` on `/t/*`), `Cache-Control: no-store` on `/t/*`, `/_next/image` 400 on `/t/*/opengraph-image` and `/t/*/twitter-image`, and 200 on `/bracket-magic-banner-white.png`.
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 94 passed, 0 failed (baseline 89; +5 new E2E tests).
