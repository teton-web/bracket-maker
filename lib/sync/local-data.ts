import type { PlayerList, Tournament } from '@/types/tournament';
import { PlayerListSchema, partitionTournaments, validateTournament } from '@/lib/validators';
import {
  SYNCED_DATA_APPLIED_EVENT,
  announceDataChange,
  loadPlayerLists,
  savePlayerLists,
  storageKeyFor,
} from '@/lib/storage';
import type { CollectionSyncState, LocalItem } from '@/lib/sync/engine';
import { hashRecord } from '@/lib/sync/hash';
import { idsOwnedByOtherUsers, loadSyncMeta, saveSyncMeta, type MetaStorage } from '@/lib/sync/meta';
import type { LocalCollection } from '@/lib/sync/runner';
import type { SyncCollection, SyncRecord } from '@/lib/sync/types';

/** The JSON form stored in localStorage and sent to the sync API. */
export function serializeTournament(tournament: Tournament): Record<string, unknown> {
  return {
    ...tournament,
    createdAt: tournament.createdAt.toISOString(),
    completedAt: tournament.completedAt?.toISOString() || null,
  };
}

export function serializePlayerList(list: PlayerList): Record<string, unknown> {
  return {
    id: list.id,
    name: list.name,
    players: list.players.map((player) => ({ name: player.name })),
    createdAt: list.createdAt.toISOString(),
    updatedAt: list.updatedAt.toISOString(),
  };
}

function readJson(key: string): unknown {
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function readJsonFrom(storage: MetaStorage, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

/** Valid saved tournaments, serialized. Entries that fail validation are never synced. */
export function readLocalTournaments(userId?: string | null): LocalItem[] {
  return partitionTournaments(readJson(storageKeyFor('tournaments', userId))).valid.map((t) => ({
    id: t.id,
    data: serializeTournament(t),
  }));
}

/** The server copies this app can read, as tournaments, and the ids of the ones it can't. */
export function tournamentsFromRecords(records: SyncRecord[]): { tournaments: Tournament[]; rejected: string[] } {
  const tournaments: Tournament[] = [];
  const rejected: string[] = [];
  for (const record of records) {
    const tournament = validateTournament(record.data);
    if (tournament && tournament.id === record.id) tournaments.push(tournament);
    else rejected.push(record.id);
  }
  return { tournaments, rejected };
}

function parsePlayerList(data: unknown): PlayerList | null {
  const result = PlayerListSchema.safeParse(data);
  return result.success ? result.data : null;
}

export function readLocalPlayerLists(userId?: string | null): LocalItem[] {
  const raw = readJson(storageKeyFor('player-lists', userId));
  if (!Array.isArray(raw)) return [];
  const items: LocalItem[] = [];
  for (const entry of raw) {
    const list = parsePlayerList(entry);
    if (list) items.push({ id: list.id, data: serializePlayerList(list) });
  }
  return items;
}

/** Player lists for one storage scope (account or guest). */
export function localPlayerListsFor(userId?: string | null): LocalCollection {
  return {
    read: () => readLocalPlayerLists(userId),
    apply({ upsert, remove }) {
      const rejected: string[] = [];
      const byId = new Map(loadPlayerLists(userId).map((list) => [list.id, list]));
      for (const record of upsert) {
        const list = parsePlayerList(record.data);
        if (list && list.id === record.id) byId.set(list.id, list);
        else rejected.push(record.id);
      }
      for (const id of remove) byId.delete(id);
      if (!savePlayerLists([...byId.values()], userId)) return { rejected, saved: false };
      announceDataChange(SYNCED_DATA_APPLIED_EVENT, 'player-lists', undefined, userId);
      return { rejected, saved: true };
    },
  };
}

/** Player lists live in lib/storage (not React state), so sync writes them directly. */
export const localPlayerLists: LocalCollection = localPlayerListsFor(null);

function hasSignedInHashes(state: CollectionSyncState): boolean {
  return (
    Object.keys(state.tracked).length > 0 ||
    Object.values(state.changes).some((change) => Boolean(change.hash))
  );
}

function matchesSignedInHash(state: CollectionSyncState, id: string, hash: string): boolean {
  const change = state.changes[id];
  if (change?.hash && change.hash === hash) return true;
  if (state.tracked[id]?.hash === hash) return true;
  return false;
}

function isLegacyPendingWithoutHash(
  state: CollectionSyncState,
  id: string,
  ownedByOthers: ReadonlySet<string>
): boolean {
  if (!state.pending.includes(id)) return false;
  if (state.tracked[id]) return false;
  const change = state.changes[id];
  if (change && change.hash !== '') return false;
  return !ownedByOthers.has(id);
}

function hasLegacyPendingWithoutHash(
  state: CollectionSyncState,
  ownedByOthers: ReadonlySet<string>
): boolean {
  return state.pending.some((id) => isLegacyPendingWithoutHash(state, id, ownedByOthers));
}

function migrateCollection(
  storage: MetaStorage,
  userId: string,
  collection: SyncCollection,
  state: CollectionSyncState,
  readValidItems: (raw: unknown) => { id: string; data: Record<string, unknown> }[],
  now: () => number
): { migrated: boolean; nextState: CollectionSyncState; stateChanged: boolean } {
  const accountKey = storageKeyFor(collection, userId);
  const accountExists = storage.getItem(accountKey) !== null;
  const ownedByOthers = idsOwnedByOtherUsers(storage, userId, collection);
  const hasLegacyPending = hasLegacyPendingWithoutHash(state, ownedByOthers);

  if (!accountExists && !hasSignedInHashes(state) && !hasLegacyPending) {
    return { migrated: false, nextState: state, stateChanged: false };
  }
  if (accountExists && !hasLegacyPending) {
    return { migrated: false, nextState: state, stateChanged: false };
  }

  let existingRaw: unknown[] = [];
  const existingIds = new Set<string>();
  if (accountExists) {
    const parsedExisting = readJsonFrom(storage, accountKey);
    if (!Array.isArray(parsedExisting)) {
      return { migrated: false, nextState: state, stateChanged: false };
    }
    existingRaw = parsedExisting;
    for (const item of readValidItems(parsedExisting)) {
      existingIds.add(item.id);
    }
    for (const entry of parsedExisting) {
      if (entry && typeof entry === 'object' && 'id' in entry && typeof (entry as { id?: unknown }).id === 'string') {
        existingIds.add((entry as { id: string }).id);
      }
    }
  }

  const guestItems = readValidItems(readJsonFrom(storage, storageKeyFor(collection, null)));
  const toAdd: Record<string, unknown>[] = [];
  const legacyPendingHashes: { id: string; hash: string }[] = [];
  const seenIds = new Set<string>(existingIds);

  for (const { id, data } of guestItems) {
    if (seenIds.has(id)) continue;
    const hash = hashRecord(data);
    if (!accountExists && matchesSignedInHash(state, id, hash)) {
      seenIds.add(id);
      toAdd.push(data);
      continue;
    }
    if (isLegacyPendingWithoutHash(state, id, ownedByOthers)) {
      seenIds.add(id);
      toAdd.push(data);
      legacyPendingHashes.push({ id, hash });
    }
  }

  if (toAdd.length === 0) {
    return { migrated: false, nextState: state, stateChanged: false };
  }

  try {
    storage.setItem(accountKey, JSON.stringify(accountExists ? [...existingRaw, ...toAdd] : toAdd));
  } catch (error) {
    console.error(`Could not migrate account ${collection}:`, error);
    return { migrated: false, nextState: state, stateChanged: false };
  }

  if (legacyPendingHashes.length === 0) {
    return { migrated: true, nextState: state, stateChanged: false };
  }

  const timestamp = now();
  const changes = { ...state.changes };
  for (const { id, hash } of legacyPendingHashes) {
    const previous = changes[id];
    changes[id] = { at: previous?.at ?? timestamp, hash };
  }
  return {
    migrated: true,
    nextState: { ...state, changes },
    stateChanged: true,
  };
}

/**
 * Migration for accounts that synced under older builds sharing the guest keys.
 * Copies records whose content matches this account's tracked hash or recorded change
 * hash into the account's dedicated working copy, and migrates unambiguously owned legacy
 * pending records that have no tracked or non-empty change hash while recording their hash.
 * Records whose content does not match an existing tracked or recorded change hash are skipped.
 */
export function migrateLegacyAccountStorage(
  storage: MetaStorage,
  userId: string,
  now: () => number = Date.now
): {
  tournaments: boolean;
  playerLists: boolean;
} {
  const meta = loadSyncMeta(storage, userId);

  const tournamentsResult = migrateCollection(
    storage,
    userId,
    'tournaments',
    meta.collections.tournaments,
    (raw) =>
      partitionTournaments(raw).valid.map((tournament) => ({
        id: tournament.id,
        data: serializeTournament(tournament),
      })),
    now
  );

  const playerListsResult = migrateCollection(
    storage,
    userId,
    'player-lists',
    meta.collections['player-lists'],
    (raw) =>
      Array.isArray(raw)
        ? raw
            .map(parsePlayerList)
            .filter((list): list is PlayerList => list !== null)
            .map((list) => ({ id: list.id, data: serializePlayerList(list) }))
        : [],
    now
  );

  if (tournamentsResult.stateChanged || playerListsResult.stateChanged) {
    try {
      saveSyncMeta(storage, userId, {
        ...meta,
        collections: {
          tournaments: tournamentsResult.nextState,
          'player-lists': playerListsResult.nextState,
        },
      });
    } catch (error) {
      console.error('Could not save migrated sync state:', error);
    }
  }

  return {
    tournaments: tournamentsResult.migrated,
    playerLists: playerListsResult.migrated,
  };
}
