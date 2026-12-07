import { afterEach, describe, expect, test } from 'bun:test';
import { parseBackupFile, restoreBackup, type BackupData } from '@/lib/backup';
import { runSyncPass, type SyncSessionDeps } from '@/lib/sync/coordinator';
import { hashRecord } from '@/lib/sync/hash';
import {
  localPlayerListsFor,
  readLocalPlayerLists,
  readLocalTournaments,
  serializeTournament,
  tournamentsFromRecords,
} from '@/lib/sync/local-data';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { loadSyncMeta } from '@/lib/sync/meta';
import { PLAYER_LISTS_STORAGE_KEY, STORAGE_KEY, storageKeyFor } from '@/lib/storage';
import type { LocalCollection } from '@/lib/sync/runner';
import { inProcessApi, playerListData, tournamentData } from './helpers/sync';

const T0 = Date.parse('2026-11-29T10:00:00.000Z');

function installStorageEnv(options: { failOnKeys?: ReadonlySet<string> } = {}) {
  const globals = globalThis as unknown as Record<string, unknown>;
  const saved = {
    window: Object.getOwnPropertyDescriptor(globals, 'window'),
    localStorage: Object.getOwnPropertyDescriptor(globals, 'localStorage'),
  };

  const data = new Map<string, string>();
  const storage: Storage = {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (options.failOnKeys?.has(key)) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      data.set(key, String(value));
    },
    removeItem: (key: string) => {
      data.delete(key);
    },
    clear: () => {
      data.clear();
    },
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
  };

  const winTarget = new EventTarget();
  const win = {
    localStorage: storage,
    addEventListener: winTarget.addEventListener.bind(winTarget),
    removeEventListener: winTarget.removeEventListener.bind(winTarget),
    dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
  };

  globals.window = win;
  globals.localStorage = storage;

  return {
    storage,
    cleanup: () => {
      for (const [key, descriptor] of Object.entries(saved)) {
        if (descriptor) Object.defineProperty(globals, key, descriptor);
        else delete globals[key];
      }
    },
  };
}

function accountSyncDeps(
  storage: Storage,
  store: ReturnType<typeof createMemorySyncStore>,
  userId: string,
  clock: { now: number }
): SyncSessionDeps {
  const tournamentsLocal: LocalCollection = {
    read: () => readLocalTournaments(userId),
    apply({ upsert, remove }) {
      const { tournaments: valid, rejected } = tournamentsFromRecords(upsert);
      const removed = new Set(remove);
      const existing = readLocalTournaments(userId)
        .filter((item) => !removed.has(item.id))
        .map((item) => item.data as Record<string, unknown>);
      const byId = new Map<string, Record<string, unknown>>(
        existing.map((entry) => [entry.id as string, entry])
      );
      for (const tournament of valid) {
        byId.set(tournament.id, serializeTournament(tournament));
      }
      try {
        storage.setItem(storageKeyFor('tournaments', userId), JSON.stringify([...byId.values()]));
        return { rejected, saved: true };
      } catch {
        return { rejected, saved: false };
      }
    },
  };

  return {
    storage,
    userId,
    api: inProcessApi({ getUserId: async () => userId, getStore: () => store }, userId),
    locals: {
      tournaments: tournamentsLocal,
      'player-lists': localPlayerListsFor(userId),
    },
    guestLocals: {
      tournaments: { read: () => readLocalTournaments(null) },
      'player-lists': { read: () => readLocalPlayerLists(null) },
    },
    baseline: {
      tournaments: new Set(readLocalTournaments(null).map((item) => item.id)),
      'player-lists': new Set(readLocalPlayerLists(null).map((item) => item.id)),
    },
    now: () => clock.now,
    isActive: () => true,
    withLock: (pass) => pass(),
  };
}

let activeCleanup: (() => void) | null = null;

afterEach(() => {
  activeCleanup?.();
  activeCleanup = null;
});

describe('signed-in backup restore sync bookkeeping', () => {
  test('replace restore of tracked records is kept as a local edit and uploaded instead of overwritten by cloud copies', async () => {
    const env = installStorageEnv();
    activeCleanup = env.cleanup;

    const clock = { now: T0 };
    const store = createMemorySyncStore(() => new Date(clock.now));

    const cloudTournament = tournamentData('t1', 'Cloud Version');
    const cloudList = playerListData('l1', 'Cloud Roster');
    await store.insert('tournaments', 'alice', { id: 't1', name: 'Cloud Version', data: cloudTournament });
    await store.insert('player-lists', 'alice', { id: 'l1', name: 'Cloud Roster', data: cloudList });

    // Initial sign-in sync downloads and tracks both records
    expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');
    expect(readLocalTournaments('alice')).toEqual([{ id: 't1', data: cloudTournament }]);
    expect(readLocalPlayerLists('alice')).toEqual([{ id: 'l1', data: cloudList }]);

    // User restores a backup in Replace mode with different contents for tracked records plus a new record
    clock.now += 5000;
    const restoredTournament = tournamentData('t1', 'Restored Backup Version');
    const restoredNewTournament = tournamentData('t2', 'Restored Brand New');
    const restoredList = playerListData('l1', 'Restored Backup Roster');
    const backup: BackupData = {
      version: 1,
      exportedAt: new Date(clock.now).toISOString(),
      appName: 'bracket-maker',
      data: {
        tournaments: [
          restoredTournament as BackupData['data']['tournaments'][number],
          restoredNewTournament as BackupData['data']['tournaments'][number],
        ],
        playerLists: [restoredList as BackupData['data']['playerLists'][number]],
      },
    };

    restoreBackup(backup, 'replace', 'alice', () => clock.now);

    // Bookkeeping is persisted immediately before reload / next pass
    const metaAfterRestore = loadSyncMeta(env.storage, 'alice');
    expect(metaAfterRestore.collections.tournaments.changes.t1).toEqual({
      at: clock.now,
      hash: hashRecord(restoredTournament),
    });
    expect(metaAfterRestore.collections.tournaments.pending).toContain('t2');
    expect(metaAfterRestore.collections['player-lists'].changes.l1).toEqual({
      at: clock.now,
      hash: hashRecord(restoredList),
    });

    // Simulate reload + next sync pass: restored data is kept and uploaded to cloud
    clock.now += 1000;
    expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');

    expect(readLocalTournaments('alice').map((item) => ({ id: item.id, name: (item.data as { name: string }).name }))).toEqual([
      { id: 't1', name: 'Restored Backup Version' },
      { id: 't2', name: 'Restored Brand New' },
    ]);
    expect(readLocalPlayerLists('alice').map((item) => ({ id: item.id, name: (item.data as { name: string }).name }))).toEqual([
      { id: 'l1', name: 'Restored Backup Roster' },
    ]);

    const serverT1 = await store.get('tournaments', 'alice', 't1');
    const serverT2 = await store.get('tournaments', 'alice', 't2');
    const serverL1 = await store.get('player-lists', 'alice', 'l1');
    expect((serverT1?.data as { name?: string })?.name).toBe('Restored Backup Version');
    expect(serverT1?.version).toBe(2);
    expect((serverT2?.data as { name?: string })?.name).toBe('Restored Brand New');
    expect(serverT2?.version).toBe(1);
    expect((serverL1?.data as { name?: string })?.name).toBe('Restored Backup Roster');
    expect(serverL1?.version).toBe(2);

    const settledMeta = loadSyncMeta(env.storage, 'alice');
    expect(settledMeta.collections.tournaments.changes).toEqual({});
    expect(settledMeta.collections['player-lists'].changes).toEqual({});
  });

  test('only records sync bookkeeping for collections whose storage writes succeeded', async () => {
    const failedKey = storageKeyFor('tournaments', 'alice');
    const env = installStorageEnv({ failOnKeys: new Set([failedKey]) });
    activeCleanup = env.cleanup;

    const clock = { now: T0 };
    const store = createMemorySyncStore(() => new Date(clock.now));
    const cloudTournament = tournamentData('t1', 'Cloud Version');
    const cloudList = playerListData('l1', 'Cloud Roster');
    await store.insert('tournaments', 'alice', { id: 't1', name: 'Cloud Version', data: cloudTournament });
    await store.insert('player-lists', 'alice', { id: 'l1', name: 'Cloud Roster', data: cloudList });

    // Pre-populate account storage and sync bookkeeping as tracked
    env.storage.setItem(STORAGE_KEY, '[]');
    env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, '[]');
    env.storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([cloudList]));

    // Allow initial sync of player list (tournament write fails on storage quota)
    expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('error');

    const restoredTournament = tournamentData('t1', 'Restored Tournament');
    const restoredList = playerListData('l1', 'Restored Roster');
    const backup: BackupData = {
      version: 1,
      exportedAt: new Date(clock.now + 1000).toISOString(),
      appName: 'bracket-maker',
      data: {
        tournaments: [restoredTournament as BackupData['data']['tournaments'][number]],
        playerLists: [restoredList as BackupData['data']['playerLists'][number]],
      },
    };

    clock.now += 1000;
    expect(() => restoreBackup(backup, 'replace', 'alice', () => clock.now)).toThrow(/Failed to restore backup/);

    // Player list write succeeded and recorded its edit; tournament write failed and recorded nothing
    const meta = loadSyncMeta(env.storage, 'alice');
    expect(meta.collections['player-lists'].changes.l1).toEqual({
      at: clock.now,
      hash: hashRecord(restoredList),
    });
    expect(meta.collections.tournaments.changes.t1).toBeUndefined();
    expect(meta.collections.tournaments.pending).toEqual([]);
  });
});

describe('backup schema validation before storage writes', () => {
  test('rejects malformed player lists and tournaments in parseBackupFile and in both restore modes with both storage keys intact', () => {
    const env = installStorageEnv();
    activeCleanup = env.cleanup;

    const existingTournamentsRaw = JSON.stringify([tournamentData('orig-t1', 'Original Cup')]);
    const existingListsRaw = JSON.stringify([playerListData('orig-l1', 'Original Roster')]);
    env.storage.setItem(STORAGE_KEY, existingTournamentsRaw);
    env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, existingListsRaw);

    const malformedPayloads: unknown[] = [
      // Malformed player list with object name nested alongside a valid tournament and valid list
      {
        version: 1,
        exportedAt: new Date(T0).toISOString(),
        appName: 'bracket-maker',
        data: {
          tournaments: [tournamentData('new-t1', 'Incoming Cup')],
          playerLists: [
            playerListData('good-l1', 'Good Roster'),
            {
              id: 'bad-l1',
              name: { nested: 'object-not-string' },
              players: [{ name: 'Ann' }],
              createdAt: new Date(T0).toISOString(),
              updatedAt: new Date(T0).toISOString(),
            },
          ],
        },
      },
      // Malformed player entry inside a player list
      {
        version: 1,
        exportedAt: new Date(T0).toISOString(),
        appName: 'bracket-maker',
        data: {
          tournaments: [tournamentData('new-t1', 'Incoming Cup')],
          playerLists: [
            {
              id: 'bad-l2',
              name: 'Bad Player Entry',
              players: [{ name: { bad: 1 } }],
              createdAt: new Date(T0).toISOString(),
              updatedAt: new Date(T0).toISOString(),
            },
          ],
        },
      },
      // Malformed tournament nested alongside a valid player list
      {
        version: 1,
        exportedAt: new Date(T0).toISOString(),
        appName: 'bracket-maker',
        data: {
          tournaments: [
            {
              ...tournamentData('bad-t1', 'Broken'),
              name: { not: 'a string' },
            },
          ],
          playerLists: [playerListData('good-l2', 'Incoming Roster')],
        },
      },
    ];

    for (const payload of malformedPayloads) {
      expect(() => parseBackupFile(JSON.stringify(payload))).toThrow(/Invalid backup/);

      for (const mode of ['replace', 'merge'] as const) {
        expect(() => restoreBackup(payload as BackupData, mode, null, () => T0)).toThrow(/Failed to restore backup/);
        expect(env.storage.getItem(STORAGE_KEY)).toBe(existingTournamentsRaw);
        expect(env.storage.getItem(PLAYER_LISTS_STORAGE_KEY)).toBe(existingListsRaw);
      }
    }
  });
});
