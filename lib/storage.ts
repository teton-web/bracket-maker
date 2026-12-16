import type { Tournament, PlayerList } from '@/types/tournament';
import {
  preserveAccountLegacyEntries,
  preserveUnmigratedGuestEntries,
  rebaseAccountLegacyHashes,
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

function isStoredRecord(value: unknown): value is Record<string, unknown> & { id: string } {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof (value as { id?: unknown }).id === 'string' &&
    (value as { id: string }).id.length > 0 &&
    typeof (value as { name?: unknown }).name === 'string' &&
    Array.isArray((value as { players?: unknown }).players)
  );
}

/** Returns false when tournaments couldn't be saved (storage full) and nothing changed. */
export function saveTournaments(tournaments: Tournament[], userId?: string | null): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const key = storageKeyFor('tournaments', userId);
    const clamped = tournaments.map((t) => clampRecordNames(t));
    let entries: unknown[] = clamped;
    if (userId) {
      if (!rebaseAccountLegacyHashes(localStorage, userId, 'tournaments', key)) {
        entries = preserveAccountLegacyEntries(localStorage, userId, 'tournaments', key, clamped);
      }
    } else {
      entries = preserveUnmigratedGuestEntries(
        localStorage,
        'tournaments',
        key,
        (uid) => storageKeyFor('tournaments', uid),
        clamped
      );
    }
    const serialized = JSON.stringify(entries);
    localStorage.setItem(key, serialized);
    return true;
  } catch (error) {
    console.error('Failed to save tournaments:', error);
    return false;
  }
}

export function loadTournaments(userId?: string | null): Tournament[] {
  if (typeof window === 'undefined') return [];
  try {
    const serialized = localStorage.getItem(storageKeyFor('tournaments', userId));
    if (!serialized) return [];
    const parsed = JSON.parse(serialized);
    if (!Array.isArray(parsed)) return [];
    // Convert date strings back to Date objects, skip malformed entries, and clamp over-long names
    const tournaments: Tournament[] = [];
    for (const entry of parsed) {
      if (!isStoredRecord(entry)) continue;
      const t = entry as unknown as Tournament;
      tournaments.push(
        clampRecordNames({
          ...t,
          createdAt: new Date(t.createdAt),
          completedAt: t.completedAt ? new Date(t.completedAt) : null,
        })
      );
    }
    return tournaments;
  } catch (error) {
    console.error('Failed to load tournaments:', error);
    return [];
  }
}

export function loadVisibleTournaments(userId?: string | null): Tournament[] {
  if (!userId) return loadTournaments(null);
  const account = loadTournaments(userId);
  const accountIds = new Set(account.map((t) => t.id));
  const hidden = hiddenGuestIdsForUser(localStorage, userId, 'tournaments');
  const guest = loadTournaments(null).filter((t) => !accountIds.has(t.id) && !hidden.has(t.id));
  return [...account, ...guest];
}

export function saveTournament(tournament: Tournament, userId?: string | null): void {
  const tournaments = loadTournaments(userId);
  const index = tournaments.findIndex((t) => t.id === tournament.id);
  if (index >= 0) {
    tournaments[index] = tournament;
  } else {
    tournaments.push(tournament);
  }
  saveTournaments(tournaments, userId);
}

export function getTournament(id: string, userId?: string | null): Tournament | null {
  const tournaments = loadVisibleTournaments(userId);
  return tournaments.find((t) => t.id === id) || null;
}

export function deleteTournament(id: string, userId?: string | null): void {
  const tournaments = loadTournaments(userId);
  const filtered = tournaments.filter((t) => t.id !== id);
  saveTournaments(filtered, userId);
}

/** Returns false when the lists couldn't be saved (storage full) and nothing changed. */
export function savePlayerLists(playerLists: PlayerList[], userId?: string | null): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const key = storageKeyFor('player-lists', userId);
    const clamped = playerLists.map((list) => clampRecordNames(list));
    let entries: unknown[] = clamped;
    if (userId) {
      if (!rebaseAccountLegacyHashes(localStorage, userId, 'player-lists', key)) {
        entries = preserveAccountLegacyEntries(localStorage, userId, 'player-lists', key, clamped);
      }
    } else {
      entries = preserveUnmigratedGuestEntries(
        localStorage,
        'player-lists',
        key,
        (uid) => storageKeyFor('player-lists', uid),
        clamped
      );
    }
    const serialized = JSON.stringify(entries);
    localStorage.setItem(key, serialized);
    return true;
  } catch (error) {
    console.error('Failed to save player lists:', error);
    return false;
  }
}

export function loadPlayerLists(userId?: string | null): PlayerList[] {
  if (typeof window === 'undefined') return [];
  try {
    const serialized = localStorage.getItem(storageKeyFor('player-lists', userId));
    if (!serialized) return [];
    const parsed = JSON.parse(serialized);
    if (!Array.isArray(parsed)) return [];
    // Convert date strings back to Date objects, skip malformed entries, and clamp over-long names
    const playerLists: PlayerList[] = [];
    for (const entry of parsed) {
      if (!isStoredRecord(entry)) continue;
      const list = entry as unknown as PlayerList;
      playerLists.push(
        clampRecordNames({
          ...list,
          createdAt: new Date(list.createdAt),
          updatedAt: new Date(list.updatedAt),
        })
      );
    }
    return playerLists;
  } catch (error) {
    console.error('Failed to load player lists:', error);
    return [];
  }
}

/** Account lists plus browser-local guest lists kept on this device. */
export function loadVisiblePlayerLists(userId?: string | null): PlayerList[] {
  if (!userId) return loadPlayerLists(null);
  const account = loadPlayerLists(userId);
  const accountIds = new Set(account.map((l) => l.id));
  const hidden = hiddenGuestIdsForUser(localStorage, userId, 'player-lists');
  const guest = loadPlayerLists(null).filter((l) => !accountIds.has(l.id) && !hidden.has(l.id));
  return [...account, ...guest];
}

export function savePlayerList(playerList: PlayerList, userId?: string | null): boolean {
  if (playerList.players.length > MAX_PLAYER_LIST_PLAYERS) {
    return false;
  }
  const normalizedList = clampRecordNames(playerList);

  if (!userId) {
    const playerLists = loadPlayerLists(null);
    const index = playerLists.findIndex((l) => l.id === normalizedList.id);
    if (index >= 0) playerLists[index] = normalizedList;
    else playerLists.push(normalizedList);
    const saved = savePlayerLists(playerLists, null);
    if (saved) announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', undefined, null);
    return saved;
  }

  const accountLists = loadPlayerLists(userId);
  const accountIndex = accountLists.findIndex((l) => l.id === normalizedList.id);
  const hidden = hiddenGuestIdsForUser(localStorage, userId, 'player-lists');
  const guestLists = loadPlayerLists(null);
  const guestIndex = guestLists.findIndex((l) => l.id === normalizedList.id);

  // Editing a guest list that was kept local on this device updates guest storage only
  if (accountIndex < 0 && guestIndex >= 0 && !hidden.has(normalizedList.id)) {
    guestLists[guestIndex] = normalizedList;
    return savePlayerLists(guestLists, null);
  }

  const isNewAccountList = accountIndex < 0;
  if (accountIndex >= 0) {
    accountLists[accountIndex] = normalizedList;
  } else {
    accountLists.push(normalizedList);
  }
  const saved = savePlayerLists(accountLists, userId);
  if (!saved) return false;
  if (isNewAccountList) {
    bindPendingRecord(localStorage, userId, 'player-lists', normalizedList.id);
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
    const playerLists = loadPlayerLists(null);
    savePlayerLists(playerLists.filter((l) => l.id !== id), null);
    announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', [id], null);
    return;
  }

  const accountLists = loadPlayerLists(userId);
  if (accountLists.some((l) => l.id === id)) {
    savePlayerLists(accountLists.filter((l) => l.id !== id), userId);
    announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', [id], userId);
    return;
  }

  const hidden = hiddenGuestIdsForUser(localStorage, userId, 'player-lists');
  if (hidden.has(id)) return;
  const guestLists = loadPlayerLists(null);
  savePlayerLists(guestLists.filter((l) => l.id !== id), null);
}
