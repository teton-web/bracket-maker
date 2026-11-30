/** A share link as its owner sees it. */
export interface ShareLink {
  slug: string;
  tournamentId: string;
  createdAt: string;
  revokedAt: string | null;
}

/** What /t/[slug] needs: the tournament data behind an active link. */
export interface SharedTournamentRow {
  slug: string;
  tournamentId: string;
  data: unknown;
}

/**
 * Share links (BM-9). Owner methods only see the owner's rows; `resolve` is the one
 * public lookup and only returns links that aren't revoked. A link is deleted with its
 * tournament (ON DELETE CASCADE in Postgres).
 */
export interface ShareStore {
  /** Whether the owner has this tournament in their synced data */
  ownsTournament(ownerId: string, tournamentId: string): Promise<boolean>;
  create(ownerId: string, tournamentId: string, slug: string): Promise<ShareLink>;
  /** Active (not revoked) links for one of the owner's tournaments, oldest first */
  listActive(ownerId: string, tournamentId: string): Promise<ShareLink[]>;
  /** Revoke an active link. False when the owner has no such active link. */
  revoke(ownerId: string, slug: string): Promise<boolean>;
  resolve(slug: string): Promise<SharedTournamentRow | null>;
}
