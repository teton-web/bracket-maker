import { defineConfig } from 'drizzle-kit';

/**
 * `bun run db:generate` writes SQL migrations to ./drizzle from lib/db/schema.ts.
 * There are deliberately no credentials here: apply migrations with
 * `bun run db:migrate` (scripts/db-migrate.ts), which refuses the production
 * endpoint first. `drizzle-kit migrate` / `push` have no database to reach.
 */
export default defineConfig({
  schema: './lib/db/schema.ts',
  out: './drizzle',
  dialect: 'postgresql',
});
