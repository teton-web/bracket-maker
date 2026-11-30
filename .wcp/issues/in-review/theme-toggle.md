---
id: bm-theme-toggle
title: Restore the theme toggle (keep useTheme)
status: in-review
priority: medium
assignee: "Claude (David Solheim seat)"
lease_expires: ""
scope: Header light / dark / system toggle on hooks/useTheme.ts and lib/theme.ts (key bracket-maker-theme, legacy `theme` migration kept), no-flash inline script in the root layout that agrees with useTheme, light palette
acceptance: Accessible, keyboard-usable light / dark / system control in the header; html class follows it and persists across reload with no flash; unit tests for new pure logic; Chromium e2e for the toggle; lint 0 errors, both typechecks, unit, build (also with no env) and Chromium e2e pass
files:
  - lib/theme.ts
  - hooks/useTheme.ts
  - components/layout/ThemeToggle.tsx
  - components/layout/ThemedToaster.tsx
  - components/layout/Header.tsx
  - components/layout/ThemeStorageMigration.tsx
  - components/layout/Footer.tsx
  - components/bracket/nodes/ChampionNode.tsx
  - components/tournament/WinnerCelebration.tsx
  - app/layout.tsx
  - app/globals.css
  - app/page.tsx
  - app/tournament/[id]/page.tsx
  - tests/unit/theme.test.ts
  - tests/e2e/theme.spec.ts
  - README.md
commit: "bca7d6c79a73fe62888ea3232170d8dfa667f1a7"
reason: ""
---

The header theme toggle was removed in 5df8515 and the app has rendered dark ever since; BM-3 kept the preference key and the legacy migration but left `useTheme` unmounted. Restore a light / dark / system control that uses `useTheme`, apply the saved preference before first paint, and give the CSS variables a light palette so the light theme is usable.

Done on local `dev`, not pushed by this seat (00d25f3 was pushed for PR #6 by the manager). Commits: 00d25f3 (toggle), bca7d6c (theme review: GitHub Codex findings on PR #6).

- Header light / dark / system radio group (native radios: Tab reaches it, arrow keys move, each option labelled; `fieldset` + `legend` "Theme"). Desktop actions and the mobile menu.
- `hooks/useTheme.ts` keeps one shared store (`useSyncExternalStore` over localStorage, other tabs via `storage` events) and applies the class in a layout effect. `lib/theme.ts` adds `THEME_INIT_SCRIPT`, inlined in the root layout's `<head>` with `suppressHydrationWarning` on `<html>`; it reads `bracket-maker-theme`, then a valid legacy `theme`, else `system`, exactly like `planThemeMigration` + `resolveTheme`. Legacy migration (ThemeStorageMigration) unchanged. Default stays `system`.
- `html.light` palette in globals.css, colour logo in light mode, page headings on `--text-primary`. Toasts follow the app theme.
- Theme review (bca7d6c): WinnerCelebration's winner name used `text-white` (unreadable on the light card), now `--text-primary`; the e2e helpers open the mobile menu when the toggle isn't showing (Mobile Chrome / Mobile Safari), including after reloads.

Verified locally:
- At 00d25f3: lint 0 errors / 1 warning (AccountMenu, pre-existing), typecheck, test:typecheck, unit 65/65 (7 new: the inline script is executed against planThemeMigration + resolveTheme for 96 stored combinations), build, no-env build from `git archive`, Chromium e2e 67/67 (5 new: toggle sets the class and survives reload, System follows the OS scheme, arrow keys, saved theme applied with every JS bundle blocked).
- At bca7d6c (HEAD): theme.spec 7/7 on Chromium and 7/7 on Mobile Chrome; the previous spec fails on Mobile Chrome. Mobile Safari not run (WebKit isn't installed on this machine).
- Light mode checked by screenshot (dashboard, bracket view); dark unchanged.
- Dev-only console hint: next/image flags the lazy header logo as LCP. Kept lazy on purpose (Next's guidance for theme-swapped images, so only the shown logo loads).
