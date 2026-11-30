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
- **Share links.** Signed-in owners can share a synced tournament as a read-only link (see [Share links](#share-links)).
- **Light, dark and system themes.** Pick one from the header. The choice is saved in localStorage (`bracket-maker-theme`) and applied before the page paints. System follows the operating system setting and is the default.

## Accounts

Signing in is optional. Bracket Magic uses Neon Auth (`@neon/auth`) for email and password accounts, with sign up, email verification, sign in, forgot and reset password, and an `/account` page.

Guest mode is unchanged. Every tournament page works without a session, and guests' tournaments and player lists stay in localStorage (`bracket-maker-tournaments`, `bracket-maker-player-lists`) only.

Auth reads two environment variables from `.env.local`:

- `NEON_AUTH_BASE_URL`
- `NEON_AUTH_COOKIE_SECRET`

Without them, guest pages and the production build still work, but nobody can sign in, and `/account` redirects to the sign-in page. `.env.example` lists the variable names.

### Cloud sync

Signed-in users' tournaments and player lists also sync to Neon Postgres, so they show up on every device they sign in on. localStorage stays the working copy and the offline cache.

- **First sign-in.** If the browser already has tournaments or player lists from before you signed in, Bracket Magic asks whether to import them to your account or keep them on this device. The answer is remembered for that account in this browser. Anything you create while signed in syncs without asking.
- **Status.** The header shows Synced, Syncing, Offline, Sync error, or Sync off (no database configured). Click it to sync now. Sync also runs a second after a change, when you come back online or return to the tab, and every minute.
- **Conflicts.** Last write wins by edit time. Every upload carries when the latest local edit was made; the server keeps it as `updated_at` (never later than its own clock) and bumps `version`. A write names the revision it replaces (`version` plus `created_at`, so a deleted and re-created row isn't mistaken for the old one) and gets 409 if the server has moved on; the client then keeps whichever edit is newer, its own or the server's. A tie goes to the server. An edit made while a download is in flight is never overwritten by it. An edit to a tournament that another device deleted brings it back instead of being lost.
- **Deletes.** Deleting a tournament or player list while signed in deletes it from your account. A synced record that only disappears from this browser (another tab wrote over it, storage was cleared, a backup restore replaced it) is downloaded again, never deleted from your account. Open tabs pick up each other's saves, share the sync bookkeeping in localStorage (`bracket-maker-sync:<user id>`), and take turns syncing.
- **Server.** `app/api/sync/[collection]` and `app/api/sync/[collection]/[id]` (`tournaments`, `player-lists`) check the Neon Auth session first (401 without one) and only ever read or write the caller's own rows, so another user's tournament is a 404. Each request names the account it was planned for (`X-Sync-User`); the API refuses it (403) for any other session, so a sync that was running when you signed out or switched accounts can't touch the new account. Rows are keyed by `(id, owner_id)` because ids are made in the browser.
- **No database.** The app reads `DATABASE_URL` only when a request needs it. Without it the build and tests still pass, the sync API answers 503, and signed-in users keep working locally.
- **Signing out** leaves the synced copies in this browser's localStorage, as guest data always was.

The schema is `lib/db/schema.ts`, with Drizzle migrations checked in under `drizzle/`:

```bash
bun run db:generate                            # write a migration after changing lib/db/schema.ts
bun --env-file=.env.local run db:migrate -- --check   # print the target Neon endpoint id, change nothing
bun --env-file=.env.local run db:migrate              # apply migrations
```

`db:migrate` loads no `.env` file itself; pass one with `--env-file`. It prints only the Neon endpoint id from `DATABASE_URL` and refuses the production endpoint unless `ALLOW_PROD_MIGRATION=1` is set. It reads the host the way the Postgres driver does and refuses a URL that overrides it with a `host` or `hostaddr` parameter. `drizzle.config.ts` has no credentials, so `drizzle-kit migrate` and `push` can't skip that check.

### Share links

On a tournament page, **Share** lets a signed-in owner create, copy and revoke read-only links to a tournament that has synced to their account. Guests see a hint to sign in instead.

- A link is `/t/<slug>`, where the slug is 128 random bits from the platform CSPRNG in base64url (22 characters). Anyone with it can view the bracket without signing in: the same bracket view with no score entry, overrides or advance buttons.
- Revoking a link, deleting the tournament, an unknown slug, or a server with no `DATABASE_URL` all give a 404. The page and its OG / Twitter image are rendered per request and never cached, so a revoked link stops working at once and its image shows no data.
- The page sets OG and Twitter metadata (tournament name, format, and status or champion), a generated 1200×630 image, and `noindex`.
- `/api/shares` (create, list) and `/api/shares/[slug]` (revoke) follow the sync API's rules: 401 without a session, 404 for anything you don't own.
- The `shares` table (`slug`, `tournament_id`, `owner_id`, `created_at`, `revoked_at`) references the tournament's `(id, owner_id)` key with `ON DELETE CASCADE`.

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
| `bun run test:unit` | Unit tests for the bracket engine, layout, storage validation, theme, auth helpers and cloud sync (`bun test`) |
| `bun run test:typecheck` | Type-check the Playwright tests |
| `bun run test` | Playwright end-to-end tests (starts the dev server) |
| `bun run test:install` | Download the Playwright browsers |
| `bun run db:generate` | Generate a Drizzle migration from `lib/db/schema.ts` |
| `bun run db:migrate` | Apply migrations (guarded; see [Cloud sync](#cloud-sync)) |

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
- Neon Postgres with Drizzle ORM (`drizzle-orm`, `@neondatabase/serverless`, `drizzle-kit`)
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
│   ├── t/[slug]/         # Public read-only share page and OG image
│   ├── api/auth/         # Neon Auth route handler
│   ├── api/sync/         # Cloud sync API (signed-in users)
│   └── api/shares/       # Share link API (signed-in owners)
├── components/           # React components (bracket, match, player, auth, layout, sync, share, ui)
├── contexts/             # Tournament state (TournamentContext)
├── hooks/                # useLocalStorage, useTheme, useHydrated
├── lib/
│   ├── bracket.ts        # Bracket generation and match progression
│   ├── bracket-layout.ts # Bracket view layout
│   ├── standings.ts      # Standings and records
│   ├── storage.ts        # localStorage helpers
│   ├── validators.ts     # Zod schemas for stored data
│   ├── auth/             # Neon Auth setup
│   ├── db/               # Drizzle schema, lazy Neon client, migration guard
│   ├── sync/             # Cloud sync: API handlers, stores, client engine
│   └── share/            # Share links: slugs, API handlers, store, OG image
├── drizzle/              # Checked-in SQL migrations
├── scripts/db-migrate.ts # Guarded migration runner
├── proxy.ts              # Protects /account only (/t share pages stay public)
├── types/                # Shared TypeScript types
└── tests/                # Unit tests (tests/unit) and Playwright specs (tests/e2e)
```

## License

MIT. See [LICENSE](LICENSE).
