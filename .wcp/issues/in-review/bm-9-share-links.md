---
id: bm-9
title: "Phase 3: Shareable read-only tournament links"
status: in-review
priority: medium
assignee: "Claude (David Solheim seat)"
lease_expires: ""
scope: shares table in a new drizzle migration (unguessable base64url slug, FK to tournaments with ON DELETE CASCADE), owner create / copy / revoke on the tournament page, public read-only /t/[slug] page with OG metadata and image, 404 for revoked, unknown or unconfigured
acceptance: /t/[slug] renders the bracket read-only without sign-in and is in publicRoutes; revoked or unknown slug 404s in the page and the OG image; guests see a sign-in hint instead of share controls; unit tests for slugs, revoke and ownership; Chromium e2e for the 404 and the guest hint; build passes with no DATABASE_URL
files:
  - lib/db/schema.ts
  - drizzle/
  - lib/champion.ts
  - lib/share/
  - app/api/shares/
  - app/t/
  - components/share/
  - app/tournament/[id]/page.tsx
  - components/tournament/WinnerCelebration.tsx
  - components/bracket/BracketTree.tsx
  - components/bracket/ReactFlowBracket.tsx
  - components/bracket/nodes/MatchNode.tsx
  - components/bracket/nodes/GroupNode.tsx
  - lib/auth/public-routes.ts
  - tests/unit/share.test.ts
  - tests/unit/auth.test.ts
  - tests/fixtures/auth-mocks.ts
  - tests/e2e/sync.spec.ts
  - tests/e2e/share.spec.ts
  - README.md
  - AGENTS.md
commit: "4762d9560d6fc67c38e4540ea974cb8a672781ec"
reason: ""
---

Let an owner share a synced tournament by link. Teton BM-9. Plan: BM-5. Depends on Phase 2 (BM-8).

Done on local `dev`, not pushed. Commit: 44bbd02.

- `drizzle/0001_share_links.sql`: shares (slug PK, tournament_id, owner_id, created_at, revoked_at), FK (tournament_id, owner_id) -> tournaments (id, owner_id) ON DELETE CASCADE, index (owner_id, tournament_id). Applied to the Neon dev branch only (ep-soft-fog-bc6lxru0), through the db:migrate guard.
- Slugs: 16 bytes from crypto.getRandomValues, base64url (22 chars).
- `/api/shares` (GET list, POST create) and `/api/shares/[slug]` (DELETE revoke): 401 without a session, 404 for anything not owned, 503 without DATABASE_URL.
- `/t/[slug]`: force-dynamic, in publicRoutes, BracketTree with no handlers (no score entry, overrides or advance), static champion banner, OG + Twitter metadata and next/og images (name, format, status or champion), noindex. Revoked / unknown / malformed slug or no DATABASE_URL: 404 in the page and the images (no data, Cache-Control no-store).
- Share dialog on the tournament page: create, copy (clipboard + toast), revoke for synced tournaments the signed-in user owns; guests get "Sign in to share"; unsynced tournaments get a hint.
- Champion rules moved from WinnerCelebration to `lib/champion.ts` (server-safe).

Verified locally:
- At 44bbd02: lint 0 errors / 1 warning, typecheck, test:typecheck, unit 123/123 (slugs, handlers, revoke, cascade, loader, summary), build, no-env build (`/t/[slug]` and its images dynamic), Chromium e2e 82/82 (unknown and malformed links 404 incl. images, 401s, guest hint, owner create / copy / revoke against mocked APIs).
- Against the dev branch with a seeded completed tournament and share under a throwaway owner (rows removed after): page 200 read-only (14 match cards, 0 override buttons, 0 score hints, clicks open nothing), og/twitter tags and a 200 image/png, noindex; after revoke page 404 and image 404 with no name; link resolves to nothing after the tournament is deleted (cascade).
- At HEAD bca7d6c: Chromium e2e 85/85 (`--workers=2`, see bm-8 for the machine note).
- Not verified: the owner flow against a real signed-in account (no account created).

PR #7 Codex GitHub review of e2ec310 (2026-11-29, review 6107666889), the one BM-9 finding (the other three are on bm-8):
- P2 `components/share/ShareButton.tsx`: Create share link was enabled while the initial list request was pending; a POST that finished first was then replaced by the older list answer (`setLinks(shares)`), so the new link vanished from the dialog (reproduced). Create is now disabled until the links have loaded. Test: e2e share.spec "Create waits for the links made earlier, so their late answer never hides a new link" (fails with the fix reverted). Fixed in 4762d95, not pushed; verification on bm-8 (Chromium e2e 88/88).
