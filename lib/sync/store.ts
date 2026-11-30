import type { Revision } from '@/lib/sync/engine';
import type { SyncCollection, SyncRecord, SyncSummary } from '@/lib/sync/types';

export interface SyncWrite {
  id: string;
  name: string;
  data: unknown;
  /**
   * When the client made this edit. Stored as updated_at, capped at the server's clock
   * (a client clock running ahead can't pin a record); the server's time when absent.
   */
  editedAt?: Date;
}

/**
 * Owner-scoped storage behind the sync API. Every method takes the owner id and only
 * sees that owner's rows. lib/sync/drizzle-store.ts is the Postgres implementation;
 * lib/sync/memory-store.ts backs the unit tests.
 *
 * A revision is (version, createdAt). Versions restart at 1 when a row is deleted and
 * created again, so conditional writes match createdAt too.
 */
export interface SyncStore {
  list(collection: SyncCollection, ownerId: string): Promise<SyncSummary[]>;
  get(collection: SyncCollection, ownerId: string, id: string): Promise<SyncRecord | null>;
  /** Insert at version 1. Null when the owner already has a row with this id. */
  insert(collection: SyncCollection, ownerId: string, row: SyncWrite): Promise<SyncRecord | null>;
  /** Replace the row and bump its version, only while it is at `expected`. Null when missing or moved on. */
  update(collection: SyncCollection, ownerId: string, row: SyncWrite, expected: Revision): Promise<SyncRecord | null>;
  /** Delete the row (only at `expected` when given). True when a row was deleted. */
  remove(collection: SyncCollection, ownerId: string, id: string, expected?: Revision): Promise<boolean>;
}
