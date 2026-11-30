import type { PlayerList, Tournament } from '@/types/tournament';
import { PlayerListSchema, partitionTournaments, validateTournament } from '@/lib/validators';
import {
  PLAYER_LISTS_STORAGE_KEY,
  STORAGE_KEY,
  SYNCED_DATA_APPLIED_EVENT,
  announceDataChange,
  loadPlayerLists,
  savePlayerLists,
} from '@/lib/storage';
import type { LocalItem } from '@/lib/sync/engine';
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

/** Valid saved tournaments, serialized. Entries that fail validation are never synced. */
export function readLocalTournaments(): LocalItem[] {
  return partitionTournaments(readJson(STORAGE_KEY)).valid.map((t) => ({ id: t.id, data: serializeTournament(t) }));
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

export function readLocalPlayerLists(): LocalItem[] {
  const raw = readJson(PLAYER_LISTS_STORAGE_KEY);
  if (!Array.isArray(raw)) return [];
  const items: LocalItem[] = [];
  for (const entry of raw) {
    const list = parsePlayerList(entry);
    if (list) items.push({ id: list.id, data: serializePlayerList(list) });
  }
  return items;
}

/** Player lists live in lib/storage (not React state), so sync writes them directly. */
export const localPlayerLists: LocalCollection = {
  read: readLocalPlayerLists,
  apply({ upsert, remove }) {
    const rejected: string[] = [];
    const byId = new Map(loadPlayerLists().map((list) => [list.id, list]));
    for (const record of upsert) {
      const list = parsePlayerList(record.data);
      if (list && list.id === record.id) byId.set(list.id, list);
      else rejected.push(record.id);
    }
    for (const id of remove) byId.delete(id);
    if (!savePlayerLists([...byId.values()])) return { rejected, saved: false };
    announceDataChange(SYNCED_DATA_APPLIED_EVENT, 'player-lists');
    return { rejected, saved: true };
  },
};
