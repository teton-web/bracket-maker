import { and, asc, eq, sql } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import { runStoreOperation, type StoreLogger } from '@/lib/db/errors';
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

// Revisions travel as JavaScript dates (milliseconds). Compare at that precision, so a row
// whose created_at has microseconds (rows written before inserts set it explicitly) still matches.
function createdAtIs(table: typeof tournaments, createdAt: string) {
  return sql`date_trunc('milliseconds', ${table.createdAt}) = ${new Date(createdAt).toISOString()}::timestamptz`;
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
 * Postgres SyncStore. Each write is one statement: the revision check is part of the
 * UPDATE / DELETE condition, so two writers can't both win against the same revision.
 */
export function createDrizzleSyncStore(db: Database, log?: StoreLogger): SyncStore {
  return {
    list(collection, ownerId) {
      return runStoreOperation(
        'sync.list',
        async () => {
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
        log
      );
    },

    get(collection, ownerId, id) {
      return runStoreOperation(
        'sync.get',
        async () => {
          const table = tableFor(collection);
          const [row] = await db
            .select()
            .from(table)
            .where(and(eq(table.ownerId, ownerId), eq(table.id, id)))
            .limit(1);
          return row ? toRecord(row) : null;
        },
        log
      );
    },

    insert(collection, ownerId, write) {
      return runStoreOperation(
        'sync.insert',
        async () => {
          const table = tableFor(collection);
          const [row] = await db
            .insert(table)
            .values({
              id: write.id,
              ownerId,
              name: write.name,
              data: write.data,
              updatedAt: updatedAtFor(write.editedAt),
              // Millisecond precision (the default now() has microseconds), so the ISO
              // createdAt a client holds matches the column exactly in conditional writes
              createdAt: new Date(),
            })
            .onConflictDoNothing()
            .returning();
          return row ? toRecord(row) : null;
        },
        log
      );
    },

    update(collection, ownerId, write, expected) {
      return runStoreOperation(
        'sync.update',
        async () => {
          const table = tableFor(collection);
          const [row] = await db
            .update(table)
            .set({
              name: write.name,
              data: write.data,
              version: sql`${table.version} + 1`,
              updatedAt: updatedAtFor(write.editedAt),
            })
            .where(
              and(
                eq(table.ownerId, ownerId),
                eq(table.id, write.id),
                eq(table.version, expected.version),
                createdAtIs(table, expected.createdAt)
              )
            )
            .returning();
          return row ? toRecord(row) : null;
        },
        log
      );
    },

    remove(collection, ownerId, id, expected) {
      return runStoreOperation(
        'sync.remove',
        async () => {
          const table = tableFor(collection);
          const owned = and(eq(table.ownerId, ownerId), eq(table.id, id));
          const rows = await db
            .delete(table)
            .where(
              expected
                ? and(owned, eq(table.version, expected.version), createdAtIs(table, expected.createdAt))
                : owned
            )
            .returning({ id: table.id });
          return rows.length > 0;
        },
        log
      );
    },
  };
}
