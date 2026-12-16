/** Shared shapes for the sync API (app/api/sync) and the client sync engine (BM-8). */
import { MAX_NAME_LENGTH } from '@/lib/validators';

export const SYNC_COLLECTIONS = ['tournaments', 'player-lists'] as const;
export type SyncCollection = (typeof SYNC_COLLECTIONS)[number];

export function isSyncCollection(value: string): value is SyncCollection {
  return (SYNC_COLLECTIONS as readonly string[]).includes(value);
}

/** What the list endpoint returns per record: enough to decide what to fetch. */
export interface SyncSummary {
  id: string;
  name: string;
  version: number;
  /** ISO time of the last server write */
  updatedAt: string;
  createdAt: string;
}

export interface SyncRecord extends SyncSummary {
  /** The serialized tournament or player list */
  data: unknown;
}

/**
 * Every sync request names the account it was planned for; the API rejects it (403) when
 * that isn't the signed-in user, so work started before a sign-out or account switch
 * can't land in another account.
 */
export const SYNC_USER_HEADER = 'x-sync-user';

/** Client ids are uuid v4; anything outside this shape is not a stored record. */
export const SYNC_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * Largest PUT body the sync API accepts. Sized with headroom for the worst-case
 * fully scored tournament across all formats (UUID ids, max-length names, optional
 * fields, up to MAX_TOURNAMENT_MATCHES) while staying safely below 4,000,000 bytes
 * and the hosting platform's 4.5 MB request body limit.
 */
export const MAX_SYNC_BODY_BYTES = 3_500_000;

/** Maximum length (UTF-16 code units) for synced names in both the `name` column and stored `data`. */
export const MAX_SYNC_NAME_LENGTH = MAX_NAME_LENGTH;
