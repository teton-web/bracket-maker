import type { ShareLink, ShareStore } from '@/lib/share/store';
import type { SyncStore } from '@/lib/sync/store';

/**
 * In-memory ShareStore over a SyncStore (lib/sync/memory-store.ts in the tests).
 * A link whose tournament is gone resolves to nothing and isn't listed, like the
 * cascade delete in Postgres.
 */
export function createMemoryShareStore(sync: SyncStore, now: () => Date = () => new Date()): ShareStore & {
  links: Map<string, ShareLink & { ownerId: string }>;
} {
  const links = new Map<string, ShareLink & { ownerId: string }>();
  const view = ({ slug, tournamentId, createdAt, revokedAt }: ShareLink): ShareLink => ({
    slug,
    tournamentId,
    createdAt,
    revokedAt,
  });

  return {
    links,
    async ownsTournament(ownerId, tournamentId) {
      return (await sync.get('tournaments', ownerId, tournamentId)) !== null;
    },
    async create(ownerId, tournamentId, slug) {
      if (links.has(slug)) throw new Error('duplicate slug');
      const link = { slug, tournamentId, ownerId, createdAt: now().toISOString(), revokedAt: null };
      links.set(slug, link);
      return view(link);
    },
    async listActive(ownerId, tournamentId) {
      if (!(await sync.get('tournaments', ownerId, tournamentId))) return [];
      return [...links.values()]
        .filter((link) => link.ownerId === ownerId && link.tournamentId === tournamentId && !link.revokedAt)
        .map(view);
    },
    async revoke(ownerId, slug) {
      const link = links.get(slug);
      if (!link || link.ownerId !== ownerId || link.revokedAt) return false;
      link.revokedAt = now().toISOString();
      return true;
    },
    async resolve(slug) {
      const link = links.get(slug);
      if (!link || link.revokedAt) return null;
      const tournament = await sync.get('tournaments', link.ownerId, link.tournamentId);
      return tournament ? { slug, tournamentId: link.tournamentId, data: tournament.data } : null;
    },
  };
}
