# Bracket Magic

Tournament bracket manager for bumper pool nights, esports, and any other bracket-based competition. Live at [bracket-magic.com](https://bracket-magic.com).

You can use it without an account. Tournaments and player lists are saved in your browser's localStorage.

## Tournament formats

Pick the format when you create a tournament (`lib/bracket.ts`):

- **Single Elimination**: one loss and you're out. Brackets that aren't a power of two get byes.
- **Double Elimination** (default): winners bracket, losers bracket and Grand Finals. If the losers-bracket champion wins the first final, a bracket-reset match decides the title.
- **Round Robin**: everyone plays everyone, ranked on a standings table.
- **Swiss System**: players with similar records meet each round. There are two modes:
  - *Fixed Rounds*: a set number of rounds (default `max(3, ceil(log2(players)))`).
  - *Qualification Mode*: rounds continue until enough players reach the win target (default 3 wins, 8 qualifiers). The qualifiers then play a single elimination knockout.
- **Group Stage + Knockout**: players are snake-seeded into groups that play round robin. The top players from each group (default 2) advance to a single or double elimination knockout. Needs at least 4 players.

## Features

- **Bracket and list views.** The bracket is a zoomable, pannable [React Flow](https://reactflow.dev) graph laid out with dagre. The list view shows match cards.
- **Score entry.** Click a match to enter scores. `↑`/`↓` adjust a score, `Enter` saves, `Esc` cancels.
- **Edit completed matches.** Re-scoring a match asks for confirmation, then resets every result that depended on it.
- **Match overrides.** Swap the players in a match, or force a winner (optionally marked as a forfeit).
- **Winner celebration** when a tournament completes.
- **Player lists.** Save players for reuse, load a list into a new tournament, and import or export lists as CSV or JSON.
- **History and stats.** The History page lists completed tournaments. The Stats page ranks players by wins, losses, win rate and tournaments played.
- **Export.** Download the bracket as a PNG image, and a completed tournament as JSON or CSV.
- **Backup and restore.** Download all tournaments and player lists as one JSON file from the header. A restore can replace existing data or merge into it.
- **Light, dark and system themes.** Pick one from the header. The choice is saved in localStorage (`bracket-maker-theme`) and applied before the page paints. System follows the operating system setting and is the default.

## Accounts

Signing in is optional. Bracket Magic uses Neon Auth (`@neon/auth`) for email and password accounts, with sign up, email verification, sign in, forgot and reset password, and an `/account` page.

Guest mode is unchanged. Every tournament page works without a session, and tournaments and player lists stay in localStorage (`bracket-maker-tournaments`, `bracket-maker-player-lists`) whether you're signed in or not. Nothing is synced to an account yet.

Auth reads two environment variables from `.env.local`:

- `NEON_AUTH_BASE_URL`
- `NEON_AUTH_COOKIE_SECRET`

Without them, guest pages and the production build still work, but nobody can sign in, and `/account` redirects to the sign-in page. `.env.example` lists the variable names.

## Getting started

Prerequisites: [Bun](https://bun.sh) and Node.js 20.9 or newer (Next.js runs on Node).

```bash
git clone https://github.com/teton-web/bracket-maker.git
cd bracket-maker
bun install
bun run dev
```

Open [http://localhost:3000](http://localhost:3000).

## Commands

| Command | What it does |
| --- | --- |
| `bun install` | Install dependencies |
| `bun run dev` | Start the dev server on port 3000 |
| `bun run build` | Production build |
| `bun run start` | Serve the production build |
| `bun run typecheck` | Generate Next route types and run `tsc --noEmit` |
| `bun run lint` | ESLint over the whole repo |
| `bun run test:unit` | Unit tests for the bracket engine, layout, storage validation, theme and auth helpers (`bun test`) |
| `bun run test:typecheck` | Type-check the Playwright tests |
| `bun run test` | Playwright end-to-end tests (starts the dev server) |
| `bun run test:install` | Download the Playwright browsers |

For a quicker single-browser end-to-end run, use `bun run test --project=chromium`.

## Tech stack

- Next.js 16 (App Router) and React 19
- TypeScript
- Tailwind CSS 4
- React Flow (`@xyflow/react`) and dagre for the bracket view
- Framer Motion, canvas-confetti
- Zod to validate stored data
- Sonner for toasts
- html-to-image for PNG export
- Neon Auth (`@neon/auth`)
- Playwright and `bun test`

## Project structure

```
bracket-maker/
├── app/                  # Next.js App Router pages
│   ├── page.tsx          # Dashboard
│   ├── tournament/       # New tournament form and tournament view
│   ├── history/          # Completed tournaments
│   ├── players/          # Saved player lists
│   ├── stats/            # Player statistics
│   ├── auth/             # Sign in, sign up, verify email, password reset
│   ├── account/          # Signed-in account page
│   └── api/auth/         # Neon Auth route handler
├── components/           # React components (bracket, match, player, auth, layout, ui)
├── contexts/             # Tournament state (TournamentContext)
├── hooks/                # useLocalStorage, useTheme, useHydrated
├── lib/
│   ├── bracket.ts        # Bracket generation and match progression
│   ├── bracket-layout.ts # Bracket view layout
│   ├── standings.ts      # Standings and records
│   ├── storage.ts        # localStorage helpers
│   ├── validators.ts     # Zod schemas for stored data
│   └── auth/             # Neon Auth setup
├── proxy.ts              # Protects /account only
├── types/                # Shared TypeScript types
└── tests/                # Unit tests (tests/unit) and Playwright specs (tests/e2e)
```

## License

MIT. See [LICENSE](LICENSE).
