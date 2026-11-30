/**
 * Apply the checked-in Drizzle migrations in ./drizzle.
 *
 *   bun --env-file=.env.local run db:migrate            # guard, then migrate
 *   bun --env-file=.env.local run db:migrate -- --check # guard only: print the target endpoint id
 *
 * The guard (lib/db/migration-guard.ts) runs first and exits 1 for the production endpoint
 * unless ALLOW_PROD_MIGRATION=1. Only the endpoint id is printed, never DATABASE_URL.
 * Migrations run in one transaction over Neon's WebSocket driver.
 */
import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { migrate } from 'drizzle-orm/neon-serverless/migrator';
import { checkMigrationTarget } from '../lib/db/migration-guard';

const check = checkMigrationTarget(process.env);
if (!check.ok) {
  console.error(check.message);
  process.exit(1);
}
console.log(check.message);

if (process.argv.includes('--check')) {
  console.log('--check: guard passed, no migrations applied.');
  process.exit(0);
}

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
try {
  await migrate(drizzle({ client: pool }), { migrationsFolder: './drizzle' });
  console.log(`Migrations applied to ${check.endpointId}.`);
} catch (error) {
  // The driver's error can quote connection details; print the message only
  console.error(`Migration failed on ${check.endpointId}: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
} finally {
  await pool.end();
}
