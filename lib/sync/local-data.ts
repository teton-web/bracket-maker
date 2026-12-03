import type { PlayerList, Tournament } from '@/types/tournament';
import { PlayerListSchema, partitionTournaments, validateTournament } from '@/lib/validators';
import {
  SYNCED_DATA_APPLIED_EVENT,
  announceDataChange,
  loadPlayerLists,
  savePlayerLists,
  storageKeyFor,
} from '@/lib/storage';
import type { LocalItem } from '@/lib/sync/engine';
import { hashRecord } from '@/lib/sync/hash';
import { loadSyncMeta, type MetaStorage } from '@/lib/sync/meta';
import type { LocalCollection } from '@/lib/sync/runner';
import type { SyncRecord } from '@/lib/sync/types';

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

/**
 * One-time migration for accounts that synced under older builds sharing the guest keys.
 * Copies only records matching this account's own tracked hash, recorded change hash, or
 * pending list into the account's dedicated working copy; any guest-modified copy is skipped.
 */
export function migrateLegacyAccountStorage(storage: MetaStorage, userId: string): {
  tournaments: boolean;
  playerLists: boolean;
} {
  const meta = loadSyncMeta(storage, userId);
  let migratedTournaments = false;
  let migratedPlayerLists = false;

  const tournamentKey = storageKeyFor('tournaments', userId);
  if (storage.getItem(tournamentKey) === null) {
    const state = meta.collections.tournaments;
    const hasRecords =
      Object.keys(state.tracked).length > 0 ||
      Object.keys(state.changes).length > 0 ||
      state.pending.length > 0;
    if (hasRecords) {
      const guestItems = partitionTournaments(readJsonFrom(storage, storageKeyFor('tournaments', null))).valid;
      const owned = guestItems
        .map(serializeTournament)
        .filter((data) => {
          const id = data.id as string;
          const hash = hashRecord(data);
          const change = state.changes[id];
          if (change && (change.hash === hash || change.hash === '')) return true;
          if (state.tracked[id]?.hash === hash) return true;
          if (state.pending.includes(id)) return true;
          return false;
        });
      if (owned.length > 0) {
        try {
          storage.setItem(tournamentKey, JSON.stringify(owned));
          migratedTournaments = true;
        } catch (error) {
          console.error('Could not migrate account tournaments:', error);
        }
      }
    }
  }

  const listKey = storageKeyFor('player-lists', userId);
  if (storage.getItem(listKey) === null) {
    const state = meta.collections['player-lists'];
    const hasRecords =
      Object.keys(state.tracked).length > 0 ||
      Object.keys(state.changes).length > 0 ||
      state.pending.length > 0;
    if (hasRecords) {
      const raw = readJsonFrom(storage, storageKeyFor('player-lists', null));
      const guestItems = Array.isArray(raw) ? raw.map(parsePlayerList).filter((l): l is PlayerList => l !== null) : [];
      const owned = guestItems
        .map(serializePlayerList)
        .filter((data) => {
          const id = data.id as string;
          const hash = hashRecord(data);
          const change = state.changes[id];
          if (change && (change.hash === hash || change.hash === '')) return true;
          if (state.tracked[id]?.hash === hash) return true;
          if (state.pending.includes(id)) return true;
          return false;
        });
      if (owned.length > 0) {
        try {
          storage.setItem(listKey, JSON.stringify(owned));
          migratedPlayerLists = true;
        } catch (error) {
          console.error('Could not migrate account player lists:', error);
        }
      }
    }
  }

  return { tournaments: migratedTournaments, playerLists: migratedPlayerLists };
}
