import type { Tournament, PlayerList } from '@/types/tournament';
import { noteLocalChanges, notePendingCreates, type LocalItem } from '@/lib/sync/engine';
import {
  readInvalidLocalPlayerListIds,
  readInvalidLocalTournamentIds,
  readLocalPlayerLists,
  readLocalTournaments,
  serializePlayerList,
  serializeTournament,
} from '@/lib/sync/local-data';
import { loadSyncMeta, saveSyncMeta, type MetaStorage } from '@/lib/sync/meta';
import type { SyncCollection } from '@/lib/sync/types';
import { validatePlayerList, validateTournament } from '@/lib/validators';
import {
  loadTournaments,
  loadVisibleTournaments,
  saveTournaments,
  loadPlayerLists,
  loadVisiblePlayerLists,
  savePlayerLists,
} from './storage';

// Serialized versions of Tournament and PlayerList with dates as strings
type SerializedTournament = Omit<Tournament, 'createdAt' | 'completedAt'> & {
  createdAt: string;
  completedAt: string | null;
};

type SerializedPlayerList = Omit<PlayerList, 'createdAt' | 'updatedAt'> & {
  createdAt: string;
  updatedAt: string;
};

export interface BackupData {
  version: number;
  exportedAt: string;
  appName: string;
  data: {
    tournaments: SerializedTournament[];
    playerLists: SerializedPlayerList[];
  };
}

/**
 * Export all tournaments and player lists to a backup JSON string
 */
export function exportFullBackup(userId?: string | null): string {
  if (typeof window === 'undefined') {
    throw new Error('Backup can only be created in browser environment');
  }

  const tournaments = loadVisibleTournaments(userId);
  const playerLists = loadVisiblePlayerLists(userId);

  const backup: BackupData = {
    version: 1,
    exportedAt: new Date().toISOString(),
    appName: 'bracket-maker',
    data: {
      tournaments: tournaments.map((t) => ({
        ...t,
        createdAt: t.createdAt instanceof Date ? t.createdAt.toISOString() : String(t.createdAt),
        completedAt: t.completedAt instanceof Date ? t.completedAt.toISOString() : (t.completedAt ? String(t.completedAt) : null),
      })),
      playerLists: playerLists.map((list) => ({
        ...list,
        createdAt: list.createdAt instanceof Date ? list.createdAt.toISOString() : String(list.createdAt),
        updatedAt: list.updatedAt instanceof Date ? list.updatedAt.toISOString() : String(list.updatedAt),
      })),
    },
  };

  return JSON.stringify(backup, null, 2);
}

/**
 * Download backup file
 */
export function downloadBackup(userId?: string | null): void {
  try {
    const backupJson = exportFullBackup(userId);
    const blob = new Blob([backupJson], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `bracket-maker-backup-${new Date().toISOString().split('T')[0]}.json`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  } catch (error) {
    throw new Error(`Failed to create backup: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

function isValidDateInput(value: unknown): boolean {
  if (value instanceof Date) return !Number.isNaN(value.getTime());
  if (typeof value === 'string' && value.trim().length > 0) {
    return !Number.isNaN(Date.parse(value));
  }
  return false;
}

function validateBackupPayload(raw: unknown): {
  version: number;
  exportedAt: string;
  appName: string;
  tournaments: Tournament[];
  playerLists: PlayerList[];
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid backup: expected backup object');
  }
  const parsed = raw as Record<string, unknown>;

  if (typeof parsed.version !== 'number' || !Number.isFinite(parsed.version) || parsed.version <= 0) {
    throw new Error('Invalid backup: missing or invalid version field');
  }

  if (typeof parsed.exportedAt !== 'string' || !isValidDateInput(parsed.exportedAt)) {
    throw new Error('Invalid backup: missing or invalid exportedAt field');
  }

  if (typeof parsed.appName !== 'string' || parsed.appName.trim().length === 0) {
    throw new Error('Invalid backup: missing or invalid appName field');
  }

  if (!parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    throw new Error('Invalid backup: missing or invalid data field');
  }
  const data = parsed.data as Record<string, unknown>;

  if (!Array.isArray(data.tournaments)) {
    throw new Error('Invalid backup: missing or invalid tournaments array');
  }

  if (!Array.isArray(data.playerLists)) {
    throw new Error('Invalid backup: missing or invalid playerLists array');
  }

  const tournaments: Tournament[] = [];
  for (const entry of data.tournaments) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid backup: invalid tournament entry');
    }
    const candidate = entry as Record<string, unknown>;
    if (!isValidDateInput(candidate.createdAt)) {
      throw new Error('Invalid backup: tournament has invalid createdAt');
    }
    if (candidate.completedAt !== null && candidate.completedAt !== undefined && !isValidDateInput(candidate.completedAt)) {
      throw new Error('Invalid backup: tournament has invalid completedAt');
    }
    const validated = validateTournament(entry);
    if (!validated || validated.id.trim().length === 0) {
      throw new Error('Invalid backup: tournament failed schema validation');
    }
    tournaments.push(validated);
  }

  const playerLists: PlayerList[] = [];
  for (const entry of data.playerLists) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error('Invalid backup: invalid player list entry');
    }
    const candidate = entry as Record<string, unknown>;
    if (!isValidDateInput(candidate.createdAt) || !isValidDateInput(candidate.updatedAt)) {
      throw new Error('Invalid backup: player list has invalid timestamps');
    }
    const validated = validatePlayerList(entry);
    if (!validated || validated.id.trim().length === 0) {
      throw new Error('Invalid backup: player list failed schema validation');
    }
    playerLists.push(validated);
  }

  return {
    version: parsed.version,
    exportedAt: parsed.exportedAt,
    appName: parsed.appName,
    tournaments,
    playerLists,
  };
}

/**
 * Parse and validate a backup file
 */
export function parseBackupFile(content: string): BackupData {
  try {
    const parsed: unknown = JSON.parse(content);
    const validated = validateBackupPayload(parsed);

    return {
      version: validated.version,
      exportedAt: validated.exportedAt,
      appName: validated.appName,
      data: {
        tournaments: validated.tournaments.map(
          (t) => serializeTournament(t) as unknown as SerializedTournament
        ),
        playerLists: validated.playerLists.map(
          (list) => serializePlayerList(list) as unknown as SerializedPlayerList
        ),
      },
    };
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new Error('Invalid JSON format');
    }
    throw error;
  }
}

function recordRestoredChanges(
  storage: MetaStorage,
  userId: string,
  saved: { tournaments: boolean; playerLists: boolean },
  timestamp: number
): void {
  try {
    let meta = loadSyncMeta(storage, userId);
    const recordCollection = (
      collection: SyncCollection,
      items: LocalItem[],
      invalidLocalIds: ReadonlySet<string>
    ) => {
      let state = meta.collections[collection];
      const restoredIds = new Set(items.map((item) => item.id));
      const restoredLocalOnly = state.localOnly.filter((id) => restoredIds.has(id));
      if (restoredLocalOnly.length > 0) {
        state = {
          ...state,
          localOnly: state.localOnly.filter((id) => !restoredIds.has(id)),
        };
        // Earlier builds recorded declined legacy ids only in `localOnly` under
        // `importChoice === 'imported'`; preserve their owner marker in `legacyDeclined`
        // before clearing `localOnly` so the restored copy can still sync.
        if (meta.importChoice === 'imported') {
          state = {
            ...state,
            legacyDeclined: [...new Set([...(state.legacyDeclined ?? []), ...restoredLocalOnly])],
          };
        }
      }
      const created = items.map((item) => item.id).filter((id) => !state.tracked[id]);
      state = notePendingCreates(state, created);
      state = noteLocalChanges(state, items, timestamp, undefined, {
        preserveReverts: true,
        invalidLocalIds,
      });
      meta = { ...meta, collections: { ...meta.collections, [collection]: state } };
    };

    if (saved.tournaments) {
      recordCollection('tournaments', readLocalTournaments(userId), readInvalidLocalTournamentIds(userId));
    }
    if (saved.playerLists) {
      recordCollection('player-lists', readLocalPlayerLists(userId), readInvalidLocalPlayerListIds(userId));
    }

    saveSyncMeta(storage, userId, meta);
  } catch (error) {
    console.error('Could not save sync state:', error);
  }
}

/**
 * Restore backup data to localStorage
 * @param backup - Parsed backup data
 * @param mode - 'replace' clears all existing data, 'merge' keeps existing and adds new
 */
export function restoreBackup(
  backup: BackupData,
  mode: 'replace' | 'merge',
  userId?: string | null,
  now: () => number = Date.now
): void {
  if (typeof window === 'undefined') {
    throw new Error('Restore can only be performed in browser environment');
  }

  try {
    // Validate every tournament and player list entry with the storage schemas
    // before writing either collection so malformed backups leave existing storage intact.
    const { tournaments, playerLists } = validateBackupPayload(backup);

    let savedTournaments = false;
    let savedPlayerLists = false;

    if (mode === 'replace') {
      // Clear and replace all data for the active scope
      savedTournaments = saveTournaments(tournaments, userId);
      savedPlayerLists = savePlayerLists(playerLists, userId);
    } else {
      // Merge mode: keep existing, add new items (skip duplicates by ID)
      const existingTournaments = loadTournaments(userId);
      const existingPlayerLists = loadPlayerLists(userId);

      const tournamentMap = new Map(existingTournaments.map((t) => [t.id, t]));
      tournaments.forEach((t) => {
        if (!tournamentMap.has(t.id)) {
          tournamentMap.set(t.id, t);
        }
      });

      const playerListMap = new Map(existingPlayerLists.map((l) => [l.id, l]));
      playerLists.forEach((l) => {
        if (!playerListMap.has(l.id)) {
          playerListMap.set(l.id, l);
        }
      });

      savedTournaments = saveTournaments(Array.from(tournamentMap.values()), userId);
      savedPlayerLists = savePlayerLists(Array.from(playerListMap.values()), userId);
    }

    if (userId && (savedTournaments || savedPlayerLists)) {
      recordRestoredChanges(
        window.localStorage,
        userId,
        { tournaments: savedTournaments, playerLists: savedPlayerLists },
        now()
      );
    }

    if (!savedTournaments || !savedPlayerLists) {
      throw new Error('Could not save backup data to local storage');
    }
  } catch (error) {
    throw new Error(`Failed to restore backup: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * Read a file as text
 */
export function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      if (e.target?.result && typeof e.target.result === 'string') {
        resolve(e.target.result);
      } else {
        reject(new Error('Failed to read file'));
      }
    };
    reader.onerror = () => reject(new Error('Failed to read file'));
    reader.readAsText(file);
  });
}
