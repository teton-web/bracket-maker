import { emptyCollectionState, type CollectionSyncState, type ForeignContent } from '@/lib/sync/engine';
import { SYNC_COLLECTIONS, type SyncCollection } from '@/lib/sync/types';

/**
 * Per-user sync bookkeeping in localStorage under `bracket-maker-sync:<user id>`.
 * The tournaments and player lists themselves stay under their usual keys.
 */
export const SYNC_META_PREFIX = 'bracket-maker-sync:';

/** The answer to the first-sign-in import prompt, remembered per user (null: not asked yet). */
export type ImportChoice = 'imported' | 'declined';

export interface SyncMeta {
  importChoice: ImportChoice | null;
  collections: Record<SyncCollection, CollectionSyncState>;
}

export function emptySyncMeta(): SyncMeta {
  return {
    importChoice: null,
    collections: { tournaments: emptyCollectionState(), 'player-lists': emptyCollectionState() },
  };
}

export function syncMetaKey(userId: string): string {
  return `${SYNC_META_PREFIX}${userId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const strings = (value: unknown) =>
  Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string') : [];

function parseCollection(value: unknown): CollectionSyncState {
  const state = emptyCollectionState();
  if (!isRecord(value)) return state;
  if (isRecord(value.tracked)) {
    for (const [id, item] of Object.entries(value.tracked)) {
      if (isRecord(item) && Number.isInteger(item.version) && typeof item.hash === 'string') {
        // Bookkeeping from before revisions had createdAt: keep it (an empty createdAt matches
        // on version alone), so an offline edit made then is still recognised as an edit
        const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
        state.tracked[id] = { version: item.version as number, createdAt, hash: item.hash };
      }
    }
  }
  if (isRecord(value.changes)) {
    for (const [id, change] of Object.entries(value.changes)) {
      if (
        isRecord(change) &&
        typeof change.at === 'number' &&
        Number.isFinite(change.at) &&
        (change.hash === null || typeof change.hash === 'string')
      ) {
        state.changes[id] = { at: change.at, hash: change.hash };
      }
    }
  }
  // Earlier bookkeeping kept only the first change time per record: keep it as an edit
  if (isRecord(value.changedAt)) {
    for (const [id, at] of Object.entries(value.changedAt)) {
      if (typeof at === 'number' && Number.isFinite(at) && !state.changes[id]) state.changes[id] = { at, hash: '' };
    }
  }
  state.localOnly = strings(value.localOnly);
  state.pending = strings(value.pending);
  return state;
}

/** Unreadable or missing bookkeeping starts fresh; synced data is then matched by id again. */
export function parseSyncMeta(raw: string | null): SyncMeta {
  const meta = emptySyncMeta();
  if (!raw) return meta;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return meta;
  }
  if (!isRecord(parsed)) return meta;
  if (parsed.importChoice === 'imported' || parsed.importChoice === 'declined') meta.importChoice = parsed.importChoice;
  const collections = isRecord(parsed.collections) ? parsed.collections : {};
  for (const collection of SYNC_COLLECTIONS) {
    meta.collections[collection] = parseCollection(collections[collection]);
  }
  return meta;
}

export interface MetaStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  readonly length: number;
  key(index: number): string | null;
}

export function loadSyncMeta(storage: MetaStorage, userId: string): SyncMeta {
  return parseSyncMeta(storage.getItem(syncMetaKey(userId)));
}

export function saveSyncMeta(storage: MetaStorage, userId: string, meta: SyncMeta): void {
  storage.setItem(syncMetaKey(userId), JSON.stringify(meta));
}

/** The bookkeeping of every other account that has synced on this browser. */
function otherUsersStates(storage: MetaStorage, userId: string, collection: SyncCollection): CollectionSyncState[] {
  const states: CollectionSyncState[] = [];
  const own = syncMetaKey(userId);
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || !key.startsWith(SYNC_META_PREFIX) || key === own) continue;
    states.push(parseSyncMeta(storage.getItem(key)).collections[collection]);
  }
  return states;
}

/**
 * Ids another account on this browser has synced. They're cached here too (local data is
 * shared), but this user must never import or upload them.
 */
export function idsSyncedByOtherUsers(storage: MetaStorage, userId: string, collection: SyncCollection): Set<string> {
  return new Set(otherUsersStates(storage, userId, collection).flatMap((state) => Object.keys(state.tracked)));
}

/**
 * Content other accounts on this browser hold, by record id: what each last agreed with
 * its server, and its edits not uploaded yet. Two accounts can hold the same id (both
 * restored the same backup); when one signs in after the other, the local copy is the
 * other account's, not an edit of its own.
 */
export function contentHeldByOtherUsers(storage: MetaStorage, userId: string, collection: SyncCollection): ForeignContent {
  const synced = new Set<string>();
  const unsynced = new Set<string>();
  const key = (id: string, hash: string) => `${id}\u0000${hash}`;
  for (const state of otherUsersStates(storage, userId, collection)) {
    for (const [id, tracked] of Object.entries(state.tracked)) synced.add(key(id, tracked.hash));
    for (const [id, change] of Object.entries(state.changes)) if (change.hash) unsynced.add(key(id, change.hash));
  }
  return (id, hash) => (unsynced.has(key(id, hash)) ? 'unsynced' : synced.has(key(id, hash)) ? 'synced' : null);
}
