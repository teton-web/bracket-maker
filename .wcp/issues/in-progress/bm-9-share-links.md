---
id: bm-9
title: "Phase 3: Shareable read-only tournament links"
status: in-progress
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
commit: ""
reason: ""
---

Let an owner share a synced tournament by link. Teton BM-9. Plan: BM-5. Depends on Phase 2 (BM-8).
