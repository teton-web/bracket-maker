import { index, integer, jsonb, pgTable, primaryKey, text, timestamp } from 'drizzle-orm/pg-core';

/**
 * Tables for signed-in users' data (BM-8). `owner_id` is the Neon Auth user id.
 *
 * Ids come from the client (uuid v4), so two accounts can hold the same id, for example
 * after both restore one backup file. Rows are keyed by (id, owner_id) and every query
 * filters on owner_id: another account's row is never read, written or revealed.
 * `version` starts at 1 and goes up by one on every write; a write that names an older
 * version is rejected with 409 (lib/sync/handlers.ts).
 */
function syncedColumns() {
  return {
    id: text('id').notNull(),
    ownerId: text('owner_id').notNull(),
    name: text('name').notNull(),
    data: jsonb('data').notNull(),
    version: integer('version').notNull().default(1),
    updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
    createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  };
}

export const tournaments = pgTable('tournaments', syncedColumns(), (table) => [
  primaryKey({ name: 'tournaments_pkey', columns: [table.id, table.ownerId] }),
  index('tournaments_owner_id_idx').on(table.ownerId),
]);

export const playerLists = pgTable('player_lists', syncedColumns(), (table) => [
  primaryKey({ name: 'player_lists_pkey', columns: [table.id, table.ownerId] }),
  index('player_lists_owner_id_idx').on(table.ownerId),
]);
