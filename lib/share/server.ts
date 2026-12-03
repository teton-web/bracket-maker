import { cache } from 'react';
import type { Tournament } from '@/types/tournament';
import { getDb } from '@/lib/db/client';
import { createDrizzleShareStore } from '@/lib/share/drizzle-store';
import type { ShareDeps } from '@/lib/share/handlers';
import { isShareSlug } from '@/lib/share/slug';
import type { ShareStore } from '@/lib/share/store';
import { getSessionUserId } from '@/lib/sync/session';
import { validateTournament } from '@/lib/validators';

/** The share store over Postgres, or null without DATABASE_URL. */
export function serverShareStore(): ShareStore | null {
  const db = getDb();
  return db ? createDrizzleShareStore(db) : null;
}

export const serverShareDeps: ShareDeps = {
  getUserId: getSessionUserId,
  getStore: serverShareStore,
};

/**
 * The tournament behind an active share link, or null for a malformed, unknown or
 * revoked slug, a deleted tournament, data this app can't read, or no database.
 * Callers turn null into a 404.
 */
export async function loadSharedTournament(
  slug: string,
  getStore: () => ShareStore | null = serverShareStore
): Promise<Tournament | null> {
  if (!isShareSlug(slug)) return null;
  const store = getStore();
  if (!store) return null;
  let row;
  try {
    row = await store.resolve(slug);
  } catch {
    return null;
  }
  if (!row) return null;
  const tournament = validateTournament(row.data);
  return tournament && tournament.id === row.tournamentId ? tournament : null;
}

/** loadSharedTournament once per request (metadata, page and OG image share it). */
export const getSharedTournament = cache((slug: string) => loadSharedTournament(slug));
