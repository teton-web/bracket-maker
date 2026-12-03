import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import { runStoreOperation, type StoreLogger } from '@/lib/db/errors';
import { shares, tournaments } from '@/lib/db/schema';
import type { ShareLink, ShareStore } from '@/lib/share/store';

type ShareRow = typeof shares.$inferSelect;

function toLink(row: ShareRow): ShareLink {
  return {
    slug: row.slug,
    tournamentId: row.tournamentId,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
  };
}

/** Postgres ShareStore. `resolve` joins on (tournament id, owner id), the shares foreign key. */
export function createDrizzleShareStore(db: Database, log?: StoreLogger): ShareStore {
  return {
    ownsTournament(ownerId, tournamentId) {
      return runStoreOperation(
        'share.ownsTournament',
        async () => {
          const rows = await db
            .select({ id: tournaments.id })
            .from(tournaments)
            .where(and(eq(tournaments.ownerId, ownerId), eq(tournaments.id, tournamentId)))
            .limit(1);
          return rows.length > 0;
        },
        log
      );
    },

    create(ownerId, tournamentId, slug) {
      return runStoreOperation(
        'share.create',
        async () => {
          const [row] = await db.insert(shares).values({ slug, tournamentId, ownerId }).returning();
          return toLink(row);
        },
        log
      );
    },

    listActive(ownerId, tournamentId) {
      return runStoreOperation(
        'share.listActive',
        async () => {
          const rows = await db
            .select()
            .from(shares)
            .where(and(eq(shares.ownerId, ownerId), eq(shares.tournamentId, tournamentId), isNull(shares.revokedAt)))
            .orderBy(asc(shares.createdAt));
          return rows.map(toLink);
        },
        log
      );
    },

    revoke(ownerId, slug) {
      return runStoreOperation(
        'share.revoke',
        async () => {
          const rows = await db
            .update(shares)
            .set({ revokedAt: new Date() })
            .where(and(eq(shares.slug, slug), eq(shares.ownerId, ownerId), isNull(shares.revokedAt)))
            .returning({ slug: shares.slug });
          return rows.length > 0;
        },
        log
      );
    },

    resolve(slug) {
      return runStoreOperation(
        'share.resolve',
        async () => {
          const [row] = await db
            .select({ slug: shares.slug, tournamentId: shares.tournamentId, data: tournaments.data })
            .from(shares)
            .innerJoin(tournaments, and(eq(tournaments.id, shares.tournamentId), eq(tournaments.ownerId, shares.ownerId)))
            .where(and(eq(shares.slug, slug), isNull(shares.revokedAt)))
            .limit(1);
          return row ?? null;
        },
        log
      );
    },
  };
}
