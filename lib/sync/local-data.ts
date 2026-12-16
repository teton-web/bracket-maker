import type { PlayerList, Tournament } from '@/types/tournament';
import {
  PlayerListSchema,
  clampName,
  partitionPlayerLists,
  partitionTournaments,
  validateTournament,
} from '@/lib/validators';
import {
  SYNCED_DATA_APPLIED_EVENT,
  announceDataChange,
  storageKeyFor,
} from '@/lib/storage';
import type { CollectionSyncState, LocalItem } from '@/lib/sync/engine';
import { hashRecord } from '@/lib/sync/hash';
import { contentHeldByOtherUsers, idsOwnedByOtherUsers, loadSyncMeta, saveSyncMeta, type MetaStorage } from '@/lib/sync/meta';
import type { LocalCollection } from '@/lib/sync/runner';
import type { SyncCollection, SyncRecord } from '@/lib/sync/types';

/** The JSON form stored in localStorage and sent to the sync API. */
export function serializeTournament(tournament: Tournament): Record<string, unknown> {
  return {
    ...tournament,
    name: clampName(tournament.name),
    players: tournament.players.map((player) => ({
      ...player,
      name: clampName(player.name),
    })),
    createdAt: tournament.createdAt.toISOString(),
    completedAt: tournament.completedAt?.toISOString() || null,
  };
}

export function serializePlayerList(list: PlayerList): Record<string, unknown> {
  return {
    id: list.id,
    name: clampName(list.name),
    players: list.players.map((player) => ({ name: clampName(player.name) })),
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

function extractRawIds(entries: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  for (const entry of entries) {
    if (
      entry &&
      typeof entry === 'object' &&
      !Array.isArray(entry) &&
      typeof (entry as { id?: unknown }).id === 'string' &&
      (entry as { id: string }).id.length > 0
    ) {
      ids.add((entry as { id: string }).id);
    }
  }
  return ids;
}

/**
 * When reading legacy storage shortened any name on `raw`, return the hash of the
 * pre-clamp serialized record so sync still recognizes unchanged tracked copies and
 * queued pre-upgrade offline edits. Returns undefined when no name changed.
 */
function legacyPreClampHash(raw: unknown, serialized: Record<string, unknown>): string | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const record = raw as { name?: unknown; players?: unknown };
  const rawName = typeof record.name === 'string' ? record.name : undefined;
  let changed = rawName !== undefined && rawName !== serialized.name;

  const serializedPlayers = Array.isArray(serialized.players)
    ? (serialized.players as Array<Record<string, unknown>>)
    : null;
  const rawPlayers = Array.isArray(record.players) ? record.players : null;
  let restoredPlayers = serializedPlayers;

  if (serializedPlayers && rawPlayers && rawPlayers.length === serializedPlayers.length) {
    let playersChanged = false;
    const mapped = serializedPlayers.map((player, index) => {
      const rawPlayer = rawPlayers[index];
      if (
        rawPlayer &&
        typeof rawPlayer === 'object' &&
        !Array.isArray(rawPlayer) &&
        typeof (rawPlayer as { name?: unknown }).name === 'string'
      ) {
        const rawPlayerName = (rawPlayer as { name: string }).name;
        if (rawPlayerName !== player.name) {
          playersChanged = true;
          return { ...player, name: rawPlayerName };
        }
      }
      return player;
    });
    if (playersChanged) {
      restoredPlayers = mapped;
      changed = true;
    }
  }

  if (!changed) return undefined;
  return hashRecord({
    ...serialized,
    ...(rawName !== undefined ? { name: rawName } : {}),
    ...(restoredPlayers !== null ? { players: restoredPlayers } : {}),
  });
}

function parseLocalTournamentItem(entry: unknown): (LocalItem & { data: Record<string, unknown> }) | null {
  const tournament = partitionTournaments([entry]).valid[0];
  if (!tournament) return null;
  const data = serializeTournament(tournament);
  const legacyHash = legacyPreClampHash(entry, data);
  return legacyHash ? { id: tournament.id, data, legacyHash } : { id: tournament.id, data };
}

function parseLocalPlayerListItem(entry: unknown): (LocalItem & { data: Record<string, unknown> }) | null {
  const list = partitionPlayerLists([entry]).valid[0];
  if (!list) return null;
  const data = serializePlayerList(list);
  const legacyHash = legacyPreClampHash(entry, data);
  return legacyHash ? { id: list.id, data, legacyHash } : { id: list.id, data };
}

/** Valid saved tournaments, serialized. Entries that fail validation are never synced. */
export function readLocalTournaments(userId?: string | null): LocalItem[] {
  const raw = readJson(storageKeyFor('tournaments', userId));
  if (!Array.isArray(raw)) return [];
  const items: LocalItem[] = [];
  for (const entry of raw) {
    const item = parseLocalTournamentItem(entry);
    if (item) items.push(item);
  }
  return items;
}

/** Ids of saved tournaments that failed validation and must be left untouched by sync. */
export function readInvalidLocalTournamentIds(userId?: string | null): Set<string> {
  return extractRawIds(partitionTournaments(readJson(storageKeyFor('tournaments', userId))).invalid);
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

function saveRawPlayerLists(entries: unknown[], userId?: string | null): boolean {
  if (typeof window === 'undefined') return false;
  try {
    window.localStorage.setItem(storageKeyFor('player-lists', userId), JSON.stringify(entries));
    return true;
  } catch (error) {
    console.error('Failed to save player lists:', error);
    return false;
  }
}

export function readLocalPlayerLists(userId?: string | null): LocalItem[] {
  const raw = readJson(storageKeyFor('player-lists', userId));
  if (!Array.isArray(raw)) return [];
  const items: LocalItem[] = [];
  for (const entry of raw) {
    const item = parseLocalPlayerListItem(entry);
    if (item) items.push(item);
  }
  return items;
}

/** Ids of saved player lists that failed validation and must be left untouched by sync. */
export function readInvalidLocalPlayerListIds(userId?: string | null): Set<string> {
  return extractRawIds(partitionPlayerLists(readJson(storageKeyFor('player-lists', userId))).invalid);
}

/** Player lists for one storage scope (account or guest). */
export function localPlayerListsFor(userId?: string | null): LocalCollection {
  return {
    read: () => readLocalPlayerLists(userId),
    readInvalidIds: () => readInvalidLocalPlayerListIds(userId),
    apply({ upsert, remove }) {
      const rejected: string[] = [];
      const { valid, invalid } = partitionPlayerLists(readJson(storageKeyFor('player-lists', userId)));
      const invalidIds = extractRawIds(invalid);
      const byId = new Map(valid.map((list) => [list.id, list]));
      for (const record of upsert) {
        if (invalidIds.has(record.id)) continue;
        const list = parsePlayerList(record.data);
        if (list && list.id === record.id) byId.set(list.id, list);
        else rejected.push(record.id);
      }
      for (const id of remove) {
        if (invalidIds.has(id)) continue;
        byId.delete(id);
      }
      const nextEntries = [...[...byId.values()].map(serializePlayerList), ...invalid];
      if (!saveRawPlayerLists(nextEntries, userId)) return { rejected, saved: false };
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
  parseValidItem: (entry: unknown) => { id: string; data: Record<string, unknown>; legacyHash?: string } | null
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

  const existingIds = new Set<string>();
  if (accountExists) {
    const parsedExisting = readJsonFrom(storage, accountKey);
    if (!Array.isArray(parsedExisting)) {
      return { migrated: false, nextState: state, stateChanged: false };
    }
    for (const entry of parsedExisting) {
      const parsed = parseValidItem(entry);
      if (parsed) existingIds.add(parsed.id);
      if (entry && typeof entry === 'object' && 'id' in entry && typeof (entry as { id?: unknown }).id === 'string') {
        existingIds.add((entry as { id: string }).id);
      }
    }
  }

  const guestKey = storageKeyFor(collection, null);
  const rawGuest = readJsonFrom(storage, guestKey);
  if (!Array.isArray(rawGuest)) {
    return { migrated: false, nextState: state, stateChanged: false };
  }

  const toAdd: Record<string, unknown>[] = [];
  const deferredLegacyPending: string[] = [];
  const migratedEntries: { index: number; id: string; hash: string; legacyHash?: string }[] = [];
  const seenIds = new Set<string>(existingIds);

  for (let i = 0; i < rawGuest.length; i++) {
    const parsed = parseValidItem(rawGuest[i]);
    if (!parsed) continue;
    const { id, data, legacyHash } = parsed;
    if (seenIds.has(id)) continue;
    const hash = hashRecord(data);
    const matched =
      matchesSignedInHash(state, id, hash) || (legacyHash !== undefined && matchesSignedInHash(state, id, legacyHash));
    if (!accountExists && matched) {
      seenIds.add(id);
      toAdd.push(data);
      migratedEntries.push({ index: i, id, hash, legacyHash });
      continue;
    }
    if (isLegacyPendingWithoutHash(state, id, ownedByOthers)) {
      // Unhashed legacy pending entries live in shared guest storage and require
      // explicit owner confirmation before copying into the account working copy.
      seenIds.add(id);
      deferredLegacyPending.push(id);
    }
  }

  if (toAdd.length === 0 && deferredLegacyPending.length === 0) {
    return { migrated: false, nextState: state, stateChanged: false };
  }

  const unremovedIds: string[] = [];
  if (toAdd.length > 0) {
    try {
      storage.setItem(accountKey, JSON.stringify(toAdd));
    } catch (error) {
      console.error(`Could not migrate account ${collection}:`, error);
      return { migrated: false, nextState: state, stateChanged: false };
    }

    // Remove the exact migrated source entries from the shared guest key so deleting the
    // account copy later does not surface the old legacy copy again. Leave distinct
    // guest-edited versions, guest-only records, unreadable entries, and entries held as
    // unsynced by another account untouched.
    const foreign = contentHeldByOtherUsers(storage, userId, collection);
    const indicesToRemove = new Set<number>();
    for (const entry of migratedEntries) {
      const heldUnsynced =
        foreign(entry.id, entry.hash) === 'unsynced' ||
        (entry.legacyHash !== undefined && foreign(entry.id, entry.legacyHash) === 'unsynced');
      if (heldUnsynced) {
        unremovedIds.push(entry.id);
      } else {
        indicesToRemove.add(entry.index);
      }
    }

    if (indicesToRemove.size > 0) {
      const remainingGuest = rawGuest.filter((_, index) => !indicesToRemove.has(index));
      try {
        storage.setItem(guestKey, JSON.stringify(remainingGuest));
      } catch (error) {
        console.error(`Could not remove migrated guest ${collection}:`, error);
        for (const entry of migratedEntries) {
          if (indicesToRemove.has(entry.index)) unremovedIds.push(entry.id);
        }
      }
    }
  }

  let nextState = state;
  let stateChanged = false;

  // When a migrated record had a queued pre-upgrade edit matching its pre-clamp hash,
  // rebind the change hash to the clamped copy now stored in the account key.
  let updatedChanges: Record<string, CollectionSyncState['changes'][string]> | null = null;
  for (const entry of migratedEntries) {
    if (!entry.legacyHash) continue;
    const change = nextState.changes[entry.id];
    if (change && change.hash === entry.legacyHash) {
      updatedChanges = updatedChanges ?? { ...nextState.changes };
      updatedChanges[entry.id] = { at: change.at, hash: entry.hash };
    }
  }
  if (updatedChanges) {
    nextState = { ...nextState, changes: updatedChanges };
    stateChanged = true;
  }

  if (deferredLegacyPending.length > 0) {
    const deferredSet = new Set(deferredLegacyPending);
    const pending = nextState.pending.filter((id) => !deferredSet.has(id));
    const changes = { ...nextState.changes };
    for (const id of deferredLegacyPending) {
      if (changes[id]?.hash === '') delete changes[id];
    }
    const legacyPending = [...new Set([...(nextState.legacyPending ?? []), ...deferredLegacyPending])];
    nextState = { ...nextState, pending, changes, legacyPending };
    stateChanged = true;
  }

  if (unremovedIds.length > 0) {
    const imported = [...new Set([...(nextState.imported ?? []), ...unremovedIds])];
    nextState = { ...nextState, imported };
    stateChanged = true;
  }

  return {
    migrated: toAdd.length > 0,
    nextState,
    stateChanged,
  };
}

/**
 * Migration for accounts that synced under older builds sharing the guest keys.
 * Copies only records whose content matches this account's tracked hash or recorded
 * non-empty change hash into the account's dedicated working copy. Unhashed legacy
 * pending records stay in guest storage and are flagged for explicit owner confirmation.
 * After the account write succeeds, removes the exact migrated guest source entries while
 * leaving distinct guest-edited versions and unrelated guest records intact.
 */
export function migrateLegacyAccountStorage(
  storage: MetaStorage,
  userId: string,
  _now: () => number = Date.now
): {
  tournaments: boolean;
  playerLists: boolean;
} {
  void _now;
  const meta = loadSyncMeta(storage, userId);

  const tournamentsResult = migrateCollection(
    storage,
    userId,
    'tournaments',
    meta.collections.tournaments,
    parseLocalTournamentItem
  );

  const playerListsResult = migrateCollection(
    storage,
    userId,
    'player-lists',
    meta.collections['player-lists'],
    parseLocalPlayerListItem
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
