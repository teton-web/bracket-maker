import type { Tournament, PlayerList } from '@/types/tournament';

export const STORAGE_KEY = 'bracket-maker-tournaments';
export const PLAYER_LISTS_STORAGE_KEY = 'bracket-maker-player-lists';

export type StoredCollection = 'tournaments' | 'player-lists';

/** The user changed saved data in this tab (the sync provider uploads it when signed in). */
export const LOCAL_DATA_CHANGED_EVENT = 'bracket-maker:local-data-changed';
/** Sync wrote server copies into localStorage (pages showing that data re-read it). */
export const SYNCED_DATA_APPLIED_EVENT = 'bracket-maker:synced-data-applied';

export interface StoredDataEventDetail {
  collection: StoredCollection;
  /** Ids the user deleted. Sync deletes server copies only for these, never for records that just went missing. */
  deleted?: string[];
}

export function announceDataChange(
  event: typeof LOCAL_DATA_CHANGED_EVENT | typeof SYNCED_DATA_APPLIED_EVENT,
  collection: StoredCollection,
  deleted?: string[]
): void {
  if (typeof window === 'undefined') return;
  const detail: StoredDataEventDetail = deleted ? { collection, deleted } : { collection };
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
export function onSavedDataChange(collection: StoredCollection, listener: () => void): () => void {
  const key = collection === 'tournaments' ? STORAGE_KEY : PLAYER_LISTS_STORAGE_KEY;
  const unsubscribe = onDataChange(SYNCED_DATA_APPLIED_EVENT, collection, () => listener());
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea !== window.localStorage) return;
    if (event.key === null || event.key === key) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    unsubscribe();
    window.removeEventListener('storage', onStorage);
  };
}

export function saveTournaments(tournaments: Tournament[]): void {
  if (typeof window === 'undefined') return;
  try {
    const serialized = JSON.stringify(tournaments);
    localStorage.setItem(STORAGE_KEY, serialized);
  } catch (error) {
    console.error('Failed to save tournaments:', error);
  }
}

export function loadTournaments(): Tournament[] {
  if (typeof window === 'undefined') return [];
  try {
    const serialized = localStorage.getItem(STORAGE_KEY);
    if (!serialized) return [];
    const tournaments = JSON.parse(serialized) as Tournament[];
    // Convert date strings back to Date objects
    return tournaments.map((t) => ({
      ...t,
      createdAt: new Date(t.createdAt),
      completedAt: t.completedAt ? new Date(t.completedAt) : null,
    }));
  } catch (error) {
    console.error('Failed to load tournaments:', error);
    return [];
  }
}

export function saveTournament(tournament: Tournament): void {
  const tournaments = loadTournaments();
  const index = tournaments.findIndex((t) => t.id === tournament.id);
  if (index >= 0) {
    tournaments[index] = tournament;
  } else {
    tournaments.push(tournament);
  }
  saveTournaments(tournaments);
}

export function getTournament(id: string): Tournament | null {
  const tournaments = loadTournaments();
  return tournaments.find((t) => t.id === id) || null;
}

export function deleteTournament(id: string): void {
  const tournaments = loadTournaments();
  const filtered = tournaments.filter((t) => t.id !== id);
  saveTournaments(filtered);
}

/** Returns false when the lists couldn't be saved (storage full) and nothing changed. */
export function savePlayerLists(playerLists: PlayerList[]): boolean {
  if (typeof window === 'undefined') return false;
  try {
    const serialized = JSON.stringify(playerLists);
    localStorage.setItem(PLAYER_LISTS_STORAGE_KEY, serialized);
    return true;
  } catch (error) {
    console.error('Failed to save player lists:', error);
    return false;
  }
}

export function loadPlayerLists(): PlayerList[] {
  if (typeof window === 'undefined') return [];
  try {
    const serialized = localStorage.getItem(PLAYER_LISTS_STORAGE_KEY);
    if (!serialized) return [];
    const playerLists = JSON.parse(serialized) as PlayerList[];
    // Convert date strings back to Date objects
    return playerLists.map((list) => ({
      ...list,
      createdAt: new Date(list.createdAt),
      updatedAt: new Date(list.updatedAt),
    }));
  } catch (error) {
    console.error('Failed to load player lists:', error);
    return [];
  }
}

export function savePlayerList(playerList: PlayerList): void {
  const playerLists = loadPlayerLists();
  const index = playerLists.findIndex((l) => l.id === playerList.id);
  if (index >= 0) {
    playerLists[index] = playerList;
  } else {
    playerLists.push(playerList);
  }
  savePlayerLists(playerLists);
  announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists');
}

export function getPlayerList(id: string): PlayerList | null {
  const playerLists = loadPlayerLists();
  return playerLists.find((l) => l.id === id) || null;
}

export function deletePlayerList(id: string): void {
  const playerLists = loadPlayerLists();
  const filtered = playerLists.filter((l) => l.id !== id);
  savePlayerLists(filtered);
  announceDataChange(LOCAL_DATA_CHANGED_EVENT, 'player-lists', [id]);
}
