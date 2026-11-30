import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import { playerLists, tournaments } from '@/lib/db/schema';
import type { SyncStore } from '@/lib/sync/store';
import type { SyncCollection, SyncRecord } from '@/lib/sync/types';

// Both tables have the same columns (lib/db/schema.ts syncedColumns); the cast lets one
// implementation serve both without a union of table types
function tableFor(collection: SyncCollection): typeof tournaments {
  return collection === 'tournaments' ? tournaments : (playerLists as unknown as typeof tournaments);
}

type Row = typeof tournaments.$inferSelect;

// The client's edit time, but never later than the database clock
function updatedAtFor(editedAt: Date | undefined) {
  return editedAt ? sql`least(${editedAt.toISOString()}::timestamptz, now())` : sql`now()`;
}

function toRecord(row: Row): SyncRecord {
  return {
    id: row.id,
    name: row.name,
    data: row.data,
    version: row.version,
    updatedAt: row.updatedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Postgres SyncStore. Each write is one statement: the version check is part of the
 * UPDATE / DELETE condition, so two writers can't both win against the same version.
 */
export function createDrizzleSyncStore(db: Database): SyncStore {
  return {
    async list(collection, ownerId) {
      const table = tableFor(collection);
      const rows = await db
        .select({
          id: table.id,
          name: table.name,
          version: table.version,
          updatedAt: table.updatedAt,
          createdAt: table.createdAt,
        })
        .from(table)
        .where(eq(table.ownerId, ownerId))
        .orderBy(asc(table.createdAt));
      return rows.map((row) => ({
        ...row,
        updatedAt: row.updatedAt.toISOString(),
        createdAt: row.createdAt.toISOString(),
      }));
    },

    async get(collection, ownerId, id) {
      const table = tableFor(collection);
      const [row] = await db
        .select()
        .from(table)
        .where(and(eq(table.ownerId, ownerId), eq(table.id, id)))
        .limit(1);
      return row ? toRecord(row) : null;
    },

    async insert(collection, ownerId, write) {
      const table = tableFor(collection);
      const [row] = await db
        .insert(table)
        .values({ id: write.id, ownerId, name: write.name, data: write.data, updatedAt: updatedAtFor(write.editedAt) })
        .onConflictDoNothing()
        .returning();
      return row ? toRecord(row) : null;
    },

    async update(collection, ownerId, write, expectedVersion) {
      const table = tableFor(collection);
      const [row] = await db
        .update(table)
        .set({
          name: write.name,
          data: write.data,
          version: sql`${table.version} + 1`,
          updatedAt: updatedAtFor(write.editedAt),
        })
        .where(and(eq(table.ownerId, ownerId), eq(table.id, write.id), eq(table.version, expectedVersion)))
        .returning();
      return row ? toRecord(row) : null;
    },

    async remove(collection, ownerId, id, expectedVersion) {
      const table = tableFor(collection);
      const owned = and(eq(table.ownerId, ownerId), eq(table.id, id));
      const rows = await db
        .delete(table)
        .where(expectedVersion === undefined ? owned : and(owned, eq(table.version, expectedVersion)))
        .returning({ id: table.id });
      return rows.length > 0;
    },
  };
}
