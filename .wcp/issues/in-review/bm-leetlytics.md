---
id: bm-leetlytics
title: "Load LeetLytics analytics on non-share pages"
status: in-review
priority: medium
assignee: "agy"
lease_expires: ""
scope: Load the LeetLytics tracking script with its public workspace key across non-share pages via AppAnalytics using next/script while keeping /t/* share routes (including unknown-slug 404s and client-side navigations from tracked pages) completely free of the script tag, preload hints, workspace key, and script/tracker requests
acceptance: LeetLytics script loads on / with src https://leetlytics.com/js/leetlytics.js and the single-constant workspace key; /t/* share routes (including /t/missing, random unknown slugs, and /t) contain no LeetLytics script, workspace key, or script requests in HTML or after hydration on direct visits or client-side navigations from tracked pages; existing Vercel analytics, referrer, and CSP assertions stay intact; lint, typecheck, test:typecheck, unit tests, production build, and Chromium e2e pass
files:
  - lib/share/privacy.ts
  - lib/share/leetlytics-guard.ts
  - components/layout/AppAnalytics.tsx
  - tests/unit/share.test.ts
  - tests/e2e/share.spec.ts
created: "2026-12-03T20:03:03Z"
---

Added LeetLytics analytics on all non-share pages on local branch `bm-leetlytics`:

- Added `shouldLoadAnalytics(pathname)` in `lib/share/privacy.ts`, failing closed on missing pathnames, `/t` and `/t/*` share paths, and the prerendered `/_not-found` template (which can also serve unmatched `/t/*` paths).
- Added `lib/share/leetlytics-guard.ts` and wired an always-mounted share-navigation boundary in `components/layout/AppAnalytics.tsx` alongside single-definition constants (`LEETLYTICS_SCRIPT_ID`, `LEETLYTICS_SCRIPT_SRC`, `LEETLYTICS_WORKSPACE_KEY`) and `<Script id="leetlytics" src={LEETLYTICS_SCRIPT_SRC} strategy="afterInteractive" async data-workspace-key={LEETLYTICS_WORKSPACE_KEY} onLoad={handleLeetLyticsLoad} />`:
  - Direct visits to `/t` and `/t/*` never emit, preload, or load LeetLytics (no reload loop because the guard only triggers when LeetLytics was injected or present in the document).
  - Client-side navigations from a tracked page into `/t` or `/t/*` (via `history.pushState` / `history.replaceState`, browser Back/Forward `popstate`, plain same-origin `<a href="/t/...">` clicks, or `usePathname()` fallback) are intercepted before LeetLytics hooks can observe the share slug, remove LeetLytics script/preload nodes, scrub any share path from `window.location` via pre-LeetLytics `History.prototype.replaceState` before unload, and force a full document navigation so the share route loads cleanly without the script or workspace key.
  - A capture-phase `pageshow` listener (removed in `dispose()`) clears the `navigatingToShare` latch and re-ensures the history wrappers when `event.persisted` is true (bfcache restore) without forcing a navigation, while `pagehide` cancels pending abort-recovery timers so bfcache stays latched until restore.
  - Cancelled, aborted, or non-unloading share navigations (e.g., Escape/`window.stop()`, synchronous `navigate` `preventDefault()` or `location.assign`/`replace` throw, `204 No Content`, downloads, or `ERR_ABORTED`) release `navigatingToShare` and re-ensure history wrappers without waiting for a persisted `pageshow` — immediately via Navigation API `navigate` signal aborts / `navigateerror` (ignoring stale pre-navigation errors) and via a `DEFAULT_NAVIGATION_RECOVERY_MS` (250ms) fallback timer when `pagehide` never fires.
- Extended unit tests in `tests/unit/share.test.ts` (31 tests in file) and Chromium E2E tests in `tests/e2e/share.spec.ts` (15 tests in file), including an active SPA-tracker stub covering `pushState`, `replaceState`, `popstate`, and `pagehide` beacons across `pushState`+`popstate`, real Next.js client navigation + browser Back, bare `/t`, unaffected non-share `/players` SPA navigation, automatic recovery after `204 No Content` and `window.stop()` cancellation (with share-link click retry) without `pageshow`, and persisted `pagehide`/`pageshow` bfcache restore recovery.

Verified locally on `bm-leetlytics` (not pushed):
- `bun run lint`: 0 errors (1 preexisting warning in `components/auth/AccountMenu.tsx`).
- `bun run typecheck` and `bun run test:typecheck`: passed.
- `bun test`: 245 passed, 0 failed across 18 unit test files.
- `DATABASE_URL="" NEON_AUTH_BASE_URL="" NEON_AUTH_COOKIE_SECRET="" bun run build`: passed (14/14 static pages; `/t/[slug]*` remain dynamic; `.next/server/app/index.html` preloads LeetLytics and `.next/server/app/_not-found.html` has 0 LeetLytics references).
- `DATABASE_URL="" bun run test --project=chromium --workers=2 --reporter=line`: 98 passed, 0 failed (including 15/15 in `tests/e2e/share.spec.ts` and 6/6 across 3x repeats of the recovery and bfcache restore tests).

## Ship progress (America/Boise)

- 2026-12-03 14:50: Committed `fa87931` ("Release the LeetLytics share guard if navigation is cancelled") on `bm-leetlytics`. Local checks: lint 0 errors, typecheck and test:typecheck passed, bun test 245/245, production build passed, Chromium e2e `--workers=2` 98/98 (share.spec.ts 15/15; recovery/bfcache tests also 3/3 repeats). Review loop stopped after this round: further Codex P2/P3 comments will be logged here rather than fixed before merge.
- 2026-12-03 14:53: Merged [PR #11](https://github.com/teton-web/bracket-maker/pull/11) into `dev` as `e73b854`. CI on `e1aa903` was green (lint/typecheck/unit/build 46s; Vercel preview Ready). Codex review of `e1aa903` completed with no new findings. Prior P2 comments (share-route script unload, bfcache latch, cancelled-navigation latch) were already addressed on the branch; leftover threaded comments are historical.
- 2026-12-03 14:56: Merged [PR #12](https://github.com/teton-web/bracket-maker/pull/12) (`Release: dev to main`) as `3555fcb`. Production deploy `dpl_EhRXRyLtmWFB4BLBh96yetZdUxyV` is Ready and aliased to `www.bracket-magic.com` and `bracket-magic.com`. Rollback target remains `dpl_FFqsA2PPFaKEZ84Pqy31w4xytyQR`.
- 2026-12-03 14:58: Prod smoke: `www` 308s to `https://bracket-magic.com/` then 200; HTML includes `data-dpl-id="dpl_EhRXRyLtmWFB4BLBh96yetZdUxyV"` and a preload of `https://leetlytics.com/js/leetlytics.js`. Playwright live load shows the script tag with `data-workspace-key="wk_admin_N150Fa3u0Lvpd_d-5OI-U-yjUNQ4UbZ_"` and `https://leetlytics.com/api/ingest` returns 200. `/t/missing` is 404 with no script, key, or leetlytics requests. Signed-out `/api/shares` and `/api/sync/tournaments` return 401 `{"error":"unauthorized"}`.
