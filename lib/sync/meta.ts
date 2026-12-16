import {
  emptyCollectionState,
  type CollectionSyncState,
  type ForeignContent,
  type RejectedRemote,
} from '@/lib/sync/engine';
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
  const imported = strings(value.imported);
  if (imported.length > 0) state.imported = imported;
  const legacyPending = strings(value.legacyPending);
  if (legacyPending.length > 0) state.legacyPending = legacyPending;
  const legacyDeclined = strings(value.legacyDeclined);
  if (legacyDeclined.length > 0) state.legacyDeclined = legacyDeclined;
  if (isRecord(value.rejected)) {
    const rejected: Record<string, RejectedRemote> = {};
    for (const [id, item] of Object.entries(value.rejected)) {
      if (
        isRecord(item) &&
        Number.isInteger(item.version) &&
        (item.version as number) >= 1 &&
        typeof item.createdAt === 'string' &&
        Number.isInteger(item.readerVersion) &&
        (item.readerVersion as number) >= 1
      ) {
        rejected[id] = {
          version: item.version as number,
          createdAt: item.createdAt,
          readerVersion: item.readerVersion as number,
        };
      }
    }
    if (Object.keys(rejected).length > 0) state.rejected = rejected;
  }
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

interface OtherUserCollection {
  meta: SyncMeta;
  state: CollectionSyncState;
}

/** The bookkeeping of every other account that has synced on this browser. */
function otherUsersCollections(
  storage: MetaStorage,
  userId: string,
  collection: SyncCollection
): OtherUserCollection[] {
  const entries: OtherUserCollection[] = [];
  const own = syncMetaKey(userId);
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || !key.startsWith(SYNC_META_PREFIX) || key === own) continue;
    const meta = parseSyncMeta(storage.getItem(key));
    entries.push({ meta, state: meta.collections[collection] });
  }
  return entries;
}

/**
 * Declined legacy pending ids recorded only in `localOnly` by earlier builds before
 * `legacyDeclined` existed. When `importChoice === 'imported'`, ordinary guest records
 * never enter `localOnly`, so those entries belong unambiguously to the declining account.
 * When `importChoice === 'declined'`, `localOnly` cannot be separated from ordinary guest
 * records kept local, so those entries remain eligible for other accounts.
 */
function inferredLegacyDeclinedIds(meta: SyncMeta, state: CollectionSyncState): string[] {
  return meta.importChoice === 'imported' ? state.localOnly : [];
}

/**
 * Ids owned by another account on this browser: synced records, pending records awaiting
 * their first upload, declined legacy records, and records with unsynced changes. This
 * user must never offer, import, or upload them.
 */
export function idsOwnedByOtherUsers(storage: MetaStorage, userId: string, collection: SyncCollection): Set<string> {
  return new Set(
    otherUsersCollections(storage, userId, collection).flatMap(({ meta, state }) => [
      ...Object.keys(state.tracked),
      ...state.pending,
      ...(state.legacyPending ?? []),
      ...(state.legacyDeclined ?? []),
      ...inferredLegacyDeclinedIds(meta, state),
      ...Object.keys(state.changes),
    ])
  );
}

/** Backwards-compatible alias covering all ids owned by other accounts on this browser. */
export const idsSyncedByOtherUsers = idsOwnedByOtherUsers;

/**
 * Guest storage ids that a signed-in user should not display from the guest working copy
 * (already imported/tracked/pending in this account, or owned by another account).
 */
export function hiddenGuestIdsForUser(storage: MetaStorage, userId: string, collection: SyncCollection): Set<string> {
  const own = loadSyncMeta(storage, userId).collections[collection];
  const hidden = idsOwnedByOtherUsers(storage, userId, collection);
  for (const id of Object.keys(own.tracked)) hidden.add(id);
  for (const id of own.pending) hidden.add(id);
  for (const id of own.imported ?? []) hidden.add(id);
  return hidden;
}

/**
 * Bind a newly created record id to its owner's pending list immediately upon creation,
 * so even an immediate reload or account switch keeps it exclusively with its creator.
 */
export function bindPendingRecord(storage: MetaStorage, userId: string, collection: SyncCollection, id: string): void {
  try {
    const meta = loadSyncMeta(storage, userId);
    const state = meta.collections[collection];
    if (state.tracked[id] || state.pending.includes(id)) return;
    saveSyncMeta(storage, userId, {
      ...meta,
      collections: {
        ...meta.collections,
        [collection]: { ...state, pending: [...state.pending, id] },
      },
    });
  } catch (error) {
    console.error('Could not save sync state:', error);
  }
}

/**
 * Content other accounts on this browser hold, by record id: what each last agreed with
 * its server, its edits not uploaded yet, and its pending creates awaiting first upload.
 */
export function contentHeldByOtherUsers(storage: MetaStorage, userId: string, collection: SyncCollection): ForeignContent {
  const synced = new Set<string>();
  const unsynced = new Set<string>();
  const pendingIds = new Set<string>();
  const key = (id: string, hash: string) => `${id}\u0000${hash}`;
  for (const { meta, state } of otherUsersCollections(storage, userId, collection)) {
    for (const [id, tracked] of Object.entries(state.tracked)) synced.add(key(id, tracked.hash));
    for (const [id, change] of Object.entries(state.changes)) if (change.hash) unsynced.add(key(id, change.hash));
    for (const id of state.pending) pendingIds.add(id);
    for (const id of state.legacyPending ?? []) pendingIds.add(id);
    for (const id of state.legacyDeclined ?? []) pendingIds.add(id);
    for (const id of inferredLegacyDeclinedIds(meta, state)) pendingIds.add(id);
  }
  return (id, hash) =>
    pendingIds.has(id) || unsynced.has(key(id, hash)) ? 'unsynced' : synced.has(key(id, hash)) ? 'synced' : null;
}
