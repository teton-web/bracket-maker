---
id: bm-3
title: Fix theme localStorage key mismatch and run e2e with bun
status: in-review
priority: medium
assignee: manager
lease_expires: ""
scope: Theme preference key (bracket-maker-theme) with migration from the legacy `theme` key, Playwright webServer on bun, Chromium e2e run on this machine
acceptance: useTheme reads and writes bracket-maker-theme, a valid legacy `theme` value is migrated and the legacy key removed, unit test covers the migration helper, Playwright webServer uses bun, Chromium e2e suite run and reported
files:
  - lib/theme.ts
  - hooks/useTheme.ts
  - hooks/useHydrated.ts
  - tests/unit/theme.test.ts
  - playwright.config.ts
  - components/layout/ThemeStorageMigration.tsx
  - app/layout.tsx
  - tests/e2e/theme.spec.ts
commit: "834ed251f883a943bfb36e70fa7f876d47bb7d9e"
reason: ""
---

The app wrote the theme preference to `theme` (hooks/useTheme.ts via useLocalStorage) while the e2e suite and the other storage keys use the `bracket-maker-*` prefix. Standardize on `bracket-maker-theme` and keep any existing setting by migrating a valid legacy `theme` value ("light" | "dark" | "system") to the new key and removing the legacy key. Switch the Playwright webServer from npm to bun.

Done on local `dev`, not pushed.

- `bracket-maker-theme` holds the preference as a plain string. `lib/theme.ts` `planThemeMigration` (pure) moves a valid legacy `theme` value (plain or JSON-encoded) to the new key and drops the legacy key; an unknown legacy value is left in place. `migrateStoredTheme` applies it to localStorage.
- `hooks/useTheme.ts` no longer sets state from effects: the system preference comes from `useSyncExternalStore`, and `hooks/useHydrated.ts` keeps the first client render equal to the server render.
- No inline no-flash theme script exists; `app/layout.tsx` renders `<html class="h-full dark">`. `useTheme` is not mounted anywhere (the header toggle was removed in 5df8515) and the old e2e theme spec was removed in BM-11.
- Codex review follow-up (834ed25, after c16a2c8): the migration never ran because `useTheme` has no callers. `components/layout/ThemeStorageMigration.tsx` in the root layout now migrates on every page load without applying the theme (the app stays dark). Mounting `useTheme` to apply a saved light preference was declined: that reverses the toggle removal and is David's call. `tests/e2e/theme.spec.ts` seeds the legacy key on the document under test; both cases fail without the component.
- `playwright.config.ts` webServer runs `bun run dev`.

Verified locally:
- `bun test`: 54/54 passing at c16a2c8 (12 new in `tests/unit/theme.test.ts`); 58/58 on final HEAD
- `bun run typecheck` and `bun run test:typecheck`: passing
- Playwright Chromium e2e (`bun run test --project=chromium`): 60/60 at c16a2c8; 62/62 at 834ed25 (2 new in `tests/e2e/theme.spec.ts`).
  One earlier run at 834ed25, made while a second production build was running, failed 2 `tournament-creation.spec.ts` tests: players were typed before the page hydrated, so the input missed the keystrokes. Re-run without the load: 62/62. `--repeat-each=5` of that spec plus the theme spec: 55/55. `addPlayers` does not wait for hydration, which is worth fixing before e2e goes into CI.
- Chromium 143.0.7499.4 (fallback ubuntu24.04 build on Arch). `bunx playwright install chromium` hung extracting the zip under Node 26 and Node 22, so the same CDN zips were unpacked into `~/.cache/ms-playwright` by hand with the `INSTALLATION_COMPLETE` marker. No sudo or system packages were needed.
