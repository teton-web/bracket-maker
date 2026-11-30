---
id: bm-theme-toggle
title: Restore the theme toggle (keep useTheme)
status: in-progress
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
commit: ""
reason: ""
---

The header theme toggle was removed in 5df8515 and the app has rendered dark ever since; BM-3 kept the preference key and the legacy migration but left `useTheme` unmounted. Restore a light / dark / system control that uses `useTheme`, apply the saved preference before first paint, and give the CSS variables a light palette so the light theme is usable.
