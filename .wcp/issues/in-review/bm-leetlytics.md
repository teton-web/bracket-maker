---
id: bm-leetlytics
title: "Load LeetLytics analytics on non-share pages"
status: in-review
priority: medium
assignee: "agy"
lease_expires: ""
scope: Load the LeetLytics tracking script with its public workspace key across non-share pages via AppAnalytics using next/script while keeping /t/* share routes (including unknown-slug 404s) completely free of the script tag, preload hints, workspace key, and script requests
acceptance: LeetLytics script loads on / with src https://leetlytics.com/js/leetlytics.js and the single-constant workspace key; /t/* share routes (including /t/missing, random unknown slugs, and /t) contain no LeetLytics script, workspace key, or script requests in HTML or after hydration; existing Vercel analytics, referrer, and CSP assertions stay intact; lint, typecheck, test:typecheck, unit tests, production build, and Chromium e2e pass
files:
  - lib/share/privacy.ts
  - components/layout/AppAnalytics.tsx
  - tests/unit/share.test.ts
  - tests/e2e/share.spec.ts
created: "2026-12-03T20:03:03Z"
---

Added LeetLytics analytics on all non-share pages on local branch `bm-leetlytics`:

- Added `shouldLoadAnalytics(pathname)` in `lib/share/privacy.ts`, failing closed on missing pathnames, `/t` and `/t/*` share paths, and the prerendered `/_not-found` template (which can also serve unmatched `/t/*` paths).
- Extended `components/layout/AppAnalytics.tsx` with single-definition constants (`LEETLYTICS_SCRIPT_SRC`, `LEETLYTICS_WORKSPACE_KEY`) and `<Script id="leetlytics" src={LEETLYTICS_SCRIPT_SRC} strategy="afterInteractive" async data-workspace-key={LEETLYTICS_WORKSPACE_KEY} />`, gated alongside Vercel Web Analytics so `/t/*` routes never emit, preload, or request the script.
- Added unit tests in `tests/unit/share.test.ts` and a Chromium E2E test in `tests/e2e/share.spec.ts` verifying script presence on `/` and complete absence (document HTML, DOM, and network requests) on `/t/missing`, `/t/<randomSlug>`, `/t`, and `/t/missing/extra`, leaving existing Vercel analytics, referrer, and CSP assertions intact.

Verified locally on `bm-leetlytics` (not pushed):
- `bun run lint`: 0 errors (1 preexisting warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck` and `bun run test:typecheck`: passed.
- `bun test`: 233 passed, 0 failed across 18 unit test files.
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed (14/14 static pages; `/t/[slug]*` remain dynamic; verified `.next/server/app/index.html` preloads LeetLytics and `.next/server/app/_not-found.html` plus production `next start` responses on `/t/missing`, `/t`, and `/t/missing/extra` contain zero LeetLytics URLs or workspace keys).
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 95 passed, 0 failed.
