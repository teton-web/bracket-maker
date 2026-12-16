import type { Tournament, PlayerList } from '@/types/tournament';
import {
  preserveAccountLegacyEntries,
  preserveUnmigratedGuestEntries,
} from '@/lib/sync/legacy-hashes';
import { bindPendingRecord, hiddenGuestIdsForUser, syncMetaKey } from '@/lib/sync/meta';
import { MAX_PLAYER_LIST_PLAYERS, clampRecordNames } from '@/lib/validators';

export const STORAGE_KEY = 'bracket-maker-tournaments';
export const PLAYER_LISTS_STORAGE_KEY = 'bracket-maker-player-lists';

export type StoredCollection = 'tournaments' | 'player-lists';

/**
 * Storage key for one collection and scope: guests keep the base keys; signed-in accounts
 * use a per-user working copy so guest edits and account caches stay separate.
 */
export function storageKeyFor(collection: StoredCollection, userId?: string | null): string {
  const base = collection === 'tournaments' ? STORAGE_KEY : PLAYER_LISTS_STORAGE_KEY;
  return userId ? `${base}:${userId}` : base;
}

/** The user changed saved data in this tab (the sync provider uploads it when signed in). */
export const LOCAL_DATA_CHANGED_EVENT = 'bracket-maker:local-data-changed';
/** Sync wrote server copies into localStorage (pages showing that data re-read it). */
export const SYNCED_DATA_APPLIED_EVENT = 'bracket-maker:synced-data-applied';

export interface StoredDataEventDetail {
  collection: StoredCollection;
  /** Ids the user deleted. Sync deletes server copies only for these, never for records that just went missing. */
  deleted?: string[];
  /** Owner scope for this write (`null` for guest storage, user id for an account working copy). */
  ownerId?: string | null;
}

export function announceDataChange(
  event: typeof LOCAL_DATA_CHANGED_EVENT | typeof SYNCED_DATA_APPLIED_EVENT,
  collection: StoredCollection,
  deleted?: string[],
  ownerId?: string | null
): void {
  if (typeof window === 'undefined') return;
  const detail: StoredDataEventDetail = {
    collection,
    ...(deleted ? { deleted } : {}),
    ...(ownerId !== undefined ? { ownerId } : {}),
  };
  window.dispatchEvent(new CustomEvent<StoredDataEventDetail>(event, { detail }));
}

/** Call `listener` when `event` fires for `collection`. Returns the unsubscribe function. */
export function onDataChange(
  event: typeof LOCAL_DATA_CHANGED_EVENT | typeof SYNCED_DATA_APPLIED_EVENT,
  collection: StoredCollection,
  listener: (detail: StoredDataEventDetail) => void
): () => void {
  const handler = (e: Event) => {
    const detail = (e as CustomEvent<StoredDataEventDetail>).detail;
    if (detail?.collection === collection) listener(detail);
  };
  window.addEventListener(event, handler);
  return () => window.removeEventListener(event, handler);
}

/**
 * Call `listener` when the saved `collection` changed under this tab: sync wrote server
 * copies here, or another tab wrote its key. Another tab's sync download only shows up
 * here that way: the account's sync bookkeeping is shared, so this tab's own passes find
 * nothing left to download. Returns the unsubscribe function.
 */
export function onSavedDataChange(
  collection: StoredCollection,
  listener: () => void,
  userId?: string | null
): () => void {
  const activeKey = storageKeyFor(collection, userId);
  const guestKey = storageKeyFor(collection, null);
  const metaKey = userId ? syncMetaKey(userId) : null;
  const unsubscribe = onDataChange(SYNCED_DATA_APPLIED_EVENT, collection, () => listener());
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== window.localStorage) return;
    if (
      event.key === null ||
      event.key === activeKey ||
      (userId && (event.key === guestKey || event.key === metaKey))
    ) {
      listener();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
}

function getLocalStorage(): Storage | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function rawEntryId(value: unknown): string | null {
  return isPlainObject(value) && typeof value.id === 'string' && value.id.length > 0
    ? value.id
    : null;
}

function isStoredRecord(value: unknown): value is Record<string, unknown> & { id: string } {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== 'string' || value.id.length === 0) return false;
  if (typeof value.name !== 'string') return false;
  if (!Array.isArray(value.players)) return false;
  return value.players.every(
    (player) => isPlainObject(player) && typeof player.name === 'string'
  );
}

function hydrateStoredTournament(entry: Record<string, unknown> & { id: string }): Tournament {
  const t = entry as unknown as Tournament;
  return clampRecordNames({
    ...t,
    createdAt: new Date(t.createdAt),
    completedAt: t.completedAt ? new Date(t.completedAt) : null,
  });
}

function hydrateStoredPlayerList(entry: Record<string, unknown> & { id: string }): PlayerList {
  const list = entry as unknown as PlayerList;
  return clampRecordNames({
    ...list,
    createdAt: new Date(list.createdAt),
    updatedAt: new Date(list.updatedAt),
  });
}

function readRawCollection(collection: StoredCollection, userId?: string | null): unknown[] {
  const storage = getLocalStorage();
  if (!storage) return [];
  try {
    const serialized = storage.getItem(storageKeyFor(collection, userId));
    if (!serialized) return [];
    const parsed: unknown = JSON.parse(serialized);
    return Array.isArray(parsed) ? parsed : [];
  } catch (error) {
    console.error(`Failed to load ${collection}:`, error);
    return [];
  }
}

interface WriteCollectionOptions {
  preserveLegacy?: boolean;
  excludeIds?: ReadonlySet<string>;
}

function writeRawCollection(
  collection: StoredCollection,
  entries: unknown[],
  userId?: string | null,
  options?: WriteCollectionOptions
): boolean {
  const storage = getLocalStorage();
  if (!storage) return false;
  try {
    const key = storageKeyFor(collection, userId);
    let toStore: unknown[] = entries;
    if (options?.preserveLegacy !== false) {
      if (userId) {
        toStore = preserveAccountLegacyEntries(
          storage,
          userId,
          collection,
          key,
          entries,
          options?.excludeIds
        );
      } else {
        toStore = preserveUnmigratedGuestEntries(
          storage,
          collection,
          key,
          (uid) => storageKeyFor(collection, uid),
          entries,
          options?.excludeIds
        );
      }
    }
    storage.setItem(key, JSON.stringify(toStore));
    return true;
  } catch (error) {
    console.error(`Failed to save ${collection}:`, error);
    return false;
  }
}

function toIsoOrFallback(date: Date, rawValue: unknown): string {
  return !Number.isNaN(date.getTime()) ? date.toISOString() : String(rawValue);
}

function formatBackupEntry(collection: StoredCollection, entry: unknown): Record<string, unknown> | null {
  if (isStoredRecord(entry)) {
    if (collection === 'tournaments') {
      const t = hydrateStoredTournament(entry);
      return {
        ...t,
        createdAt: t.createdAt instanceof Date ? toIsoOrFallback(t.createdAt, entry.createdAt) : String(t.createdAt),
        completedAt:
          t.completedAt instanceof Date
            ? toIsoOrFallback(t.completedAt, entry.completedAt)
            : t.completedAt
              ? String(t.completedAt)
              : null,
      };
    }
    const list = hydrateStoredPlayerList(entry);
    return {
      ...list,
      createdAt: list.createdAt instanceof Date ? toIsoOrFallback(list.createdAt, entry.createdAt) : String(list.createdAt),
      updatedAt: list.updatedAt instanceof Date ? toIsoOrFallback(list.updatedAt, entry.updatedAt) : String(list.updatedAt),
    };
  }
  // Preserve unreadable plain objects (e.g. future-format records) unchanged in backups,
  // while omitting null and non-object entries.
  return isPlainObject(entry) ? entry : null;
}

/**
 * Visible entries for backup export: readable records with clamped names and ISO dates,
 * plus any unreadable plain-object entries (e.g. future-format records) preserved intact.
 */
export function loadVisibleEntriesForBackup(
  collection: StoredCollection,
  userId?: string | null
): Record<string, unknown>[] {
  const formatAll = (raw: unknown[]) => {
    const out: Record<string, unknown>[] = [];
    for (const entry of raw) {
      const formatted = formatBackupEntry(collection, entry);
      if (formatted) out.push(formatted);
    }
    return out;
  };

  if (!userId) return formatAll(readRawCollection(collection, null));
  const storage = getLocalStorage();
  if (!storage) return [];
  const account = formatAll(readRawCollection(collection, userId));
  const accountIds = new Set<string>();
  for (const entry of account) {
    const id = rawEntryId(entry);
    if (id) accountIds.add(id);
  }
  const hidden = hiddenGuestIdsForUser(storage, userId, collection);
  const guest = formatAll(readRawCollection(collection, null)).filter((entry) => {
    const id = rawEntryId(entry);
    return !id || (!accountIds.has(id) && !hidden.has(id));
  });
  return [...account, ...guest];
}

/**
 * Merge incoming validated records into `collection` for `userId`, preserving existing
 * unreadable raw entries and untouched synced legacy records while clamping new entries.
 */
export function mergeStoredCollection<T extends { id: string }>(
  collection: StoredCollection,
  incoming: T[],
  userId?: string | null
): boolean {
  const raw = readRawCollection(collection, userId);
  const existingIds = new Set<string>();
  const next: unknown[] = [];

  for (const entry of raw) {
    const id = rawEntryId(entry);
    if (id) existingIds.add(id);
    next.push(isStoredRecord(entry) ? clampRecordNames(entry) : entry);
  }

  const addedIds = new Set<string>();
  for (const item of incoming) {
    if (!existingIds.has(item.id)) {
      existingIds.add(item.id);
      addedIds.add(item.id);
      next.push(clampRecordNames(item));
    }
  }

  return writeRawCollection(collection, next, userId, { excludeIds: addedIds });
}

/** Returns false when tournaments couldn't be saved (storage full) and nothing changed. */
export function saveTournaments(
  tournaments: Tournament[],
  userId?: string | null,
  options?: WriteCollectionOptions
): boolean {
  const clamped = tournaments.map((t) => clampRecordNames(t));
  return writeRawCollection('tournaments', clamped, userId, options);
}

export function loadTournaments(userId?: string | null): Tournament[] {
  const raw = readRawCollection('tournaments', userId);
  const tournaments: Tournament[] = [];
  for (const entry of raw) {
    if (!isStoredRecord(entry)) continue;
    tournaments.push(hydrateStoredTournament(entry));
  }
  return tournaments;
}

export function loadVisibleTournaments(userId?: string | null): Tournament[] {
  if (!userId) return loadTournaments(null);
  const storage = getLocalStorage();
  if (!storage) return [];
  const account = loadTournaments(userId);
  const accountIds = new Set(account.map((t) => t.id));
  const hidden = hiddenGuestIdsForUser(storage, userId, 'tournaments');
  const guest = loadTournaments(null).filter((t) => !accountIds.has(t.id) && !hidden.has(t.id));
  return [...account, ...guest];
}

export function saveTournament(tournament: Tournament, userId?: string | null): void {
  const normalized = clampRecordNames(tournament);
  const raw = readRawCollection('tournaments', userId);
  const next: unknown[] = [];
  let replaced = false;
  for (const entry of raw) {
    if (rawEntryId(entry) === normalized.id) {
      if (!replaced) {
        next.push(normalized);
        replaced = true;
      }
      continue;
    }
    next.push(isStoredRecord(entry) ? clampRecordNames(entry) : entry);
  }
  if (!replaced) next.push(normalized);
  writeRawCollection('tournaments', next, userId, {
    excludeIds: new Set([normalized.id]),
  });
}

export function getTournament(id: string, userId?: string | null): Tournament | null {
  const tournaments = loadVisibleTournaments(userId);
  return tournaments.find((t) => t.id === id) || null;
}

export function deleteTournament(id: string, userId?: string | null): void {
  const raw = readRawCollection('tournaments', userId);
  const next: unknown[] = [];
  for (const entry of raw) {
    if (rawEntryId(entry) === id) continue;
    next.push(isStoredRecord(entry) ? clampRecordNames(entry) : entry);
  }
  writeRawCollection('tournaments', next, userId);
}

/** Returns false when the lists couldn't be saved (storage full) and nothing changed. */
export function savePlayerLists(
  playerLists: PlayerList[],
  userId?: string | null,
  options?: WriteCollectionOptions
): boolean {
  const clamped = playerLists.map((list) => clampRecordNames(list));
  return writeRawCollection('player-lists', clamped, userId, options);
}

export function loadPlayerLists(userId?: string | null): PlayerList[] {
  const raw = readRawCollection('player-lists', userId);
  const playerLists: PlayerList[] = [];
  for (const entry of raw) {
    if (!isStoredRecord(entry)) continue;
    playerLists.push(hydrateStoredPlayerList(entry));
  }
  return playerLists;
}

/** Account lists plus browser-local guest lists kept on this device. */
export function loadVisiblePlayerLists(userId?: string | null): PlayerList[] {
  if (!userId) return loadPlayerLists(null);
  const storage = getLocalStorage();
  if (!storage) return [];
  const account = loadPlayerLists(userId);
  const accountIds = new Set(account.map((l) => l.id));
  const hidden = hiddenGuestIdsForUser(storage, userId, 'player-lists');
  const guest = loadPlayerLists(null).filter((l) => !accountIds.has(l.id) && !hidden.has(l.id));
  return [...account, ...guest];
}

function upsertRawPlayerList(playerList: PlayerList, scopeUserId?: string | null): boolean {
  const raw = readRawCollection('player-lists', scopeUserId);
  const next: unknown[] = [];
  let replaced = false;
  for (const entry of raw) {
    if (rawEntryId(entry) === playerList.id) {
      if (!replaced) {
        next.push(playerList);
        replaced = true;
      }
      continue;
    }
    next.push(isStoredRecord(entry) ? clampRecordNames(entry) : entry);
  }
  if (!replaced) next.push(playerList);
  return writeRawCollection('player-lists', next, scopeUserId, {
    excludeIds: new Set([playerList.id]),
  });
}

function removeRawPlayerList(id: string, scopeUserId?: string | null): boolean {
  const raw = readRawCollection('player-lists', scopeUserId);
  const next: unknown[] = [];
  for (const entry of raw) {
    if (rawEntryId(entry) === id) continue;
    next.push(isStoredRecord(entry) ? clampRecordNames(entry) : entry);
  }
  return writeRawCollection('player-lists', next, scopeUserId);
}

export function savePlayerList(playerList: PlayerList, userId?: string | null): boolean {
  if (playerList.players.length > MAX_PLAYER_LIST_PLAYERS) {
    return false;
  }
  const normalizedList = clampRecordNames(playerList);

  if (!userId) {
    const saved = upsertRawPlayerList(normalizedList, null);
    if (saved) announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', undefined, null);
    return saved;
  }

  const storage = getLocalStorage();
  if (!storage) return false;
  const accountLists = loadPlayerLists(userId);
  const accountHas = accountLists.some((l) => l.id === normalizedList.id);
  const hidden = hiddenGuestIdsForUser(storage, userId, 'player-lists');
  const guestLists = loadPlayerLists(null);
  const guestHas = guestLists.some((l) => l.id === normalizedList.id);

  // Editing a guest list that was kept local on this device updates guest storage only
  if (!accountHas && guestHas && !hidden.has(normalizedList.id)) {
    return upsertRawPlayerList(normalizedList, null);
  }

  const saved = upsertRawPlayerList(normalizedList, userId);
  if (!saved) return false;
  if (!accountHas) {
    bindPendingRecord(storage, userId, 'player-lists', normalizedList.id);
  }
  announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', undefined, userId);
  return true;
}

export function getPlayerList(id: string, userId?: string | null): PlayerList | null {
  const playerLists = loadVisiblePlayerLists(userId);
  return playerLists.find((l) => l.id === id) || null;
}

export function deletePlayerList(id: string, userId?: string | null): void {
  if (!userId) {
    removeRawPlayerList(id, null);
    announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', [id], null);
    return;
  }

  const storage = getLocalStorage();
  if (!storage) return;
  const accountLists = loadPlayerLists(userId);
  if (accountLists.some((l) => l.id === id)) {
    removeRawPlayerList(id, userId);
    announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', [id], userId);
    return;
  }

  const hidden = hiddenGuestIdsForUser(storage, userId, 'player-lists');
  if (hidden.has(id)) return;
  removeRawPlayerList(id, null);
}
