import type { PlayerList, Tournament } from '@/types/tournament';
import {
  MAX_NAME_LENGTH,
  clampName,
  partitionPlayerLists,
  partitionTournaments,
} from '@/lib/validators';
import { rebaseLegacyHashes, type CollectionSyncState, type LocalItem } from '@/lib/sync/engine';
import { hashRecord } from '@/lib/sync/hash';
import {
  SYNC_META_PREFIX,
  loadSyncMeta,
  parseSyncMeta,
  saveSyncMeta,
  type MetaStorage,
} from '@/lib/sync/meta';
import type { SyncCollection } from '@/lib/sync/types';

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

function readJsonFrom(storage: MetaStorage, key: string): unknown {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function hasOverlongName(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const record = raw as { name?: unknown; players?: unknown };
  if (typeof record.name === 'string' && record.name.length > MAX_NAME_LENGTH) {
    return true;
  }
  if (Array.isArray(record.players)) {
    for (const player of record.players) {
      if (
        player &&
        typeof player === 'object' &&
        !Array.isArray(player) &&
        typeof (player as { name?: unknown }).name === 'string' &&
        (player as { name: string }).name.length > MAX_NAME_LENGTH
      ) {
        return true;
      }
    }
  }
  return false;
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

export function parseLocalTournamentItem(entry: unknown): (LocalItem & { data: Record<string, unknown> }) | null {
  const tournament = partitionTournaments([entry]).valid[0];
  if (!tournament) return null;
  const data = serializeTournament(tournament);
  const legacyHash = legacyPreClampHash(entry, data);
  return legacyHash ? { id: tournament.id, data, legacyHash } : { id: tournament.id, data };
}

export function parseLocalPlayerListItem(entry: unknown): (LocalItem & { data: Record<string, unknown> }) | null {
  const list = partitionPlayerLists([entry]).valid[0];
  if (!list) return null;
  const data = serializePlayerList(list);
  const legacyHash = legacyPreClampHash(entry, data);
  return legacyHash ? { id: list.id, data, legacyHash } : { id: list.id, data };
}

function parseLocalItem(
  collection: SyncCollection,
  entry: unknown
): (LocalItem & { data: Record<string, unknown> }) | null {
  return collection === 'tournaments'
    ? parseLocalTournamentItem(entry)
    : parseLocalPlayerListItem(entry);
}

function collectCollectionHashes(state: CollectionSyncState, target: Set<string>): void {
  for (const [id, tracked] of Object.entries(state.tracked)) {
    target.add(`${id}\u0000${tracked.hash}`);
  }
  for (const [id, change] of Object.entries(state.changes)) {
    if (change.hash) target.add(`${id}\u0000${change.hash}`);
  }
}

function preserveMatchingLegacyEntries<T>(
  collection: SyncCollection,
  existingRaw: readonly unknown[],
  expectedHashes: ReadonlySet<string>,
  outgoing: T[]
): unknown[] {
  if (expectedHashes.size === 0) return outgoing;

  const preservedByKey = new Map<string, unknown>();
  const preservedIds = new Set<string>();
  for (const rawEntry of existingRaw) {
    if (!hasOverlongName(rawEntry)) continue;
    const parsed = parseLocalItem(collection, rawEntry);
    if (!parsed || parsed.legacyHash === undefined) continue;
    if (!expectedHashes.has(`${parsed.id}\u0000${parsed.legacyHash}`)) continue;
    const key = `${parsed.id}\u0000${hashRecord(parsed.data)}`;
    if (!preservedByKey.has(key)) {
      preservedByKey.set(key, rawEntry);
      preservedIds.add(parsed.id);
    }
  }

  if (preservedByKey.size === 0) return outgoing;

  return outgoing.map((entry) => {
    const candidate: unknown = entry;
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      Array.isArray(candidate) ||
      typeof (candidate as { id?: unknown }).id !== 'string'
    ) {
      return entry;
    }
    const id = (candidate as { id: string }).id;
    if (!preservedIds.has(id)) return entry;
    const parsedOut = parseLocalItem(collection, entry);
    if (!parsedOut) return entry;
    const match = preservedByKey.get(`${id}\u0000${hashRecord(parsedOut.data)}`);
    return match !== undefined ? match : entry;
  });
}

/**
 * Rebase any matching pre-clamp tracked or queued change hashes for `userId` before
 * overwriting the account's storage key with clamped records. Returns false only if
 * persisting updated sync metadata fails.
 */
export function rebaseAccountLegacyHashes(
  storage: MetaStorage,
  userId: string,
  collection: SyncCollection,
  accountKey: string
): boolean {
  const existingRaw = readJsonFrom(storage, accountKey);
  if (!Array.isArray(existingRaw) || !existingRaw.some(hasOverlongName)) {
    return true;
  }

  const legacyItems: LocalItem[] = [];
  for (const rawEntry of existingRaw) {
    if (!hasOverlongName(rawEntry)) continue;
    const parsed = parseLocalItem(collection, rawEntry);
    if (parsed && parsed.legacyHash !== undefined) legacyItems.push(parsed);
  }
  if (legacyItems.length === 0) return true;

  const meta = loadSyncMeta(storage, userId);
  const rebased = rebaseLegacyHashes(meta.collections[collection], legacyItems);
  if (!rebased.changed) return true;

  try {
    saveSyncMeta(storage, userId, {
      ...meta,
      collections: {
        ...meta.collections,
        [collection]: rebased.state,
      },
    });
    return true;
  } catch (error) {
    console.error('Could not save rebased sync state:', error);
    return false;
  }
}

/**
 * Fallback when `rebaseAccountLegacyHashes` could not persist sync metadata: preserve
 * raw untouched over-long entries referenced by `userId`'s sync state so a collection
 * write does not drop their pre-clamp hashes.
 */
export function preserveAccountLegacyEntries<T>(
  storage: MetaStorage,
  userId: string,
  collection: SyncCollection,
  accountKey: string,
  outgoing: T[]
): unknown[] {
  const existingRaw = readJsonFrom(storage, accountKey);
  if (!Array.isArray(existingRaw) || !existingRaw.some(hasOverlongName)) {
    return outgoing;
  }
  const hashes = new Set<string>();
  collectCollectionHashes(loadSyncMeta(storage, userId).collections[collection], hashes);
  return preserveMatchingLegacyEntries(collection, existingRaw, hashes, outgoing);
}

/**
 * Before writing to the shared guest key, preserve raw untouched over-long entries whose
 * pre-clamp hash is still referenced by an unmigrated account's sync bookkeeping so later
 * account sign-in migration still matches them. Any entry modified by the guest differs
 * in clamped hash and is written clamped without touching any account's sync state.
 */
export function preserveUnmigratedGuestEntries<T>(
  storage: MetaStorage,
  collection: SyncCollection,
  guestKey: string,
  accountKeyFor: (userId: string) => string,
  outgoing: T[]
): unknown[] {
  const existingRaw = readJsonFrom(storage, guestKey);
  if (!Array.isArray(existingRaw) || !existingRaw.some(hasOverlongName)) {
    return outgoing;
  }

  const unmigratedHashes = new Set<string>();
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (!key || !key.startsWith(SYNC_META_PREFIX)) continue;
    const uid = key.slice(SYNC_META_PREFIX.length);
    if (!uid) continue;
    if (storage.getItem(accountKeyFor(uid)) !== null) continue;
    const state = parseSyncMeta(storage.getItem(key)).collections[collection];
    collectCollectionHashes(state, unmigratedHashes);
  }

  return preserveMatchingLegacyEntries(collection, existingRaw, unmigratedHashes, outgoing);
}
