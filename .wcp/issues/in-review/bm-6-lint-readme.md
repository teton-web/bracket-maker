---
id: bm-6
title: Lint baseline and README cleanup
status: in-review
priority: medium
assignee: manager
lease_expires: ""
scope: ESLint to 0 errors with real fixes (no rule disables), `bun run lint` lints the repo and exits 0, README renamed to Bracket Magic with factual formats, accounts, bun commands and MIT license pointer
acceptance: bun run lint exits 0 with 0 errors, remaining warnings listed, unit tests, typecheck, build and Chromium e2e still pass, README is factual
files:
  - package.json
  - eslint.config.mjs
  - README.md
  - app/tournament/[id]/page.tsx
  - app/tournament/new/page.tsx
  - components/backup/BackupRestoreModal.tsx
  - components/bracket/BracketConnector.tsx
  - components/bracket/GroupKnockoutView.tsx
  - components/bracket/ReactFlowBracket.tsx
  - components/bracket/RoundRobinView.tsx
  - components/bracket/StandingsTable.tsx
  - components/bracket/SwissView.tsx
  - components/bracket/edges/BracketEdge.tsx
  - components/match/ScoreModal.tsx
  - components/player/PlayerListManager.tsx
  - components/seo/JsonLd.tsx
  - components/tournament/WinnerCelebration.tsx
  - contexts/TournamentContext.tsx
  - hooks/useLocalStorage.ts
  - lib/bracket-layout.ts
  - lib/bracket.ts
  - lib/exportTournament.ts
  - lib/validators.ts
  - tests/unit/validators.test.ts
commit: "6e0d35c8de8cf49d35c2bc3c971fa6a6052d56cb"
reason: ""
---

`bunx eslint .` reported 57 problems (26 errors, 31 warnings) and the `lint` script did not run as a repo check. Fix the errors with real types and behavior-preserving hook refactors, remove unused code, and leave only warnings whose fix would change behavior. Rewrite the README for Bracket Magic (https://bracket-magic.com) from what the code supports.

Done on local `dev`, not pushed.

- `bun run lint` is `eslint .` and exits 0: 0 errors, 1 warning (was 57 problems: 26 errors, 31 warnings). No eslint-disable comments and no rule changes; `playwright-report/` and `test-results/` are ignored as generated output.
- set-state-in-effect fixes keep the rendered output: `isLoading` and saved player lists wait for `useHydrated` (same server/hydration render, then the loaded data), ScoreModal and WinnerCelebration reset their state while rendering, Swiss settings clear in the click handlers, BracketConnector uses `useMemo`.
- Small differences, all on edge paths: a legacy tournament with non-list `matches` (or a `null` match) is kept as unreadable instead of throwing during load; ScoreModal resets on the initial score values instead of the `initialScores` object identity; celebration particles keep their random position across stage changes instead of jumping each render.
- Remaining warning: `components/auth/AccountMenu.tsx:37` `@next/next/no-location-assign-relative-destination`. The full reload after sign-out is intentional (clears client auth state), so it was left.
- README rewritten for Bracket Magic from the code: five formats, features, optional Neon Auth with guest localStorage, bun commands, MIT with a LICENSE pointer.

Verified locally:
- `bun run lint`: exit 0, 0 errors, 1 warning
- `bun test`: 56/56 passing (2 new legacy-format tests in `tests/unit/validators.test.ts`; the inference test also passes against the previous `lib/validators.ts`)
- `bun run typecheck` and `bun run test:typecheck`: passing
- `bun run build`: passing
- Playwright Chromium e2e: 60/60 passing
