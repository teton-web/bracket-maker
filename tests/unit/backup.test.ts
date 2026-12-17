import { afterEach, describe, expect, test } from 'bun:test';
import { exportFullBackup, parseBackupFile, restoreBackup, type BackupData } from '@/lib/backup';
import {
  importAll,
  importCandidateIds,
  keepLocal,
  recordLocalChange,
  runSyncPass,
  type SyncSessionDeps,
} from '@/lib/sync/coordinator';
import { hashRecord } from '@/lib/sync/hash';
import {
  localPlayerListsFor,
  migrateLegacyAccountStorage,
  readLocalPlayerLists,
  readLocalTournaments,
  serializeTournament,
  tournamentsFromRecords,
} from '@/lib/sync/local-data';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import {
  emptySyncMeta,
  hiddenGuestIdsForUser,
  idsOwnedByOtherUsers,
  loadSyncMeta,
  saveSyncMeta,
} from '@/lib/sync/meta';
import {
  PLAYER_LISTS_STORAGE_KEY,
  STORAGE_KEY,
  deletePlayerList,
  deleteTournament,
  loadPlayerLists,
  loadTournaments,
  loadVisiblePlayerLists,
  loadVisibleTournaments,
  savePlayerList,
  saveTournament,
  storageKeyFor,
} from '@/lib/storage';
import type { LocalCollection } from '@/lib/sync/runner';
import { MAX_NAME_LENGTH } from '@/lib/validators';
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

  test('merge and replace backup restores preserve declined legacy ownership after deleting the restored copy', async () => {
    for (const mode of ['merge', 'replace'] as const) {
      for (const syncBeforeDelete of [true, false] as const) {
        const env = installStorageEnv();
        activeCleanup = env.cleanup;

        const clock = { now: T0 };
        const store = createMemorySyncStore(() => new Date(clock.now));

        const legacyOriginal = tournamentData('legacy-t1', 'Alice Legacy Cup');
        const guestOther = tournamentData('guest-t1', 'Unrelated Guest Cup');
        env.storage.setItem(STORAGE_KEY, JSON.stringify([legacyOriginal, guestOther]));
        env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([]));

        const aliceInitial = emptySyncMeta();
        aliceInitial.collections.tournaments.pending = ['legacy-t1'];
        saveSyncMeta(env.storage, 'alice', aliceInitial);

        expect(migrateLegacyAccountStorage(env.storage, 'alice', () => clock.now)).toEqual({
          tournaments: false,
          playerLists: false,
        });

        const alice = accountSyncDeps(env.storage, store, 'alice', clock);
        keepLocal(alice);
        expect(loadSyncMeta(env.storage, 'alice').collections.tournaments.legacyDeclined).toEqual(['legacy-t1']);

        const bobBefore = accountSyncDeps(env.storage, store, 'bob', clock);
        expect(importCandidateIds(bobBefore, 'tournaments')).toEqual(['guest-t1']);

        // Alice restores a backup containing legacy-t1 (merge or replace)
        clock.now += 1000;
        const restoredCopy = tournamentData('legacy-t1', 'Alice Restored Copy');
        const backup: BackupData = {
          version: 1,
          exportedAt: new Date(clock.now).toISOString(),
          appName: 'bracket-maker',
          data: {
            tournaments: [restoredCopy as BackupData['data']['tournaments'][number]],
            playerLists: [],
          },
        };
        restoreBackup(backup, mode, 'alice', () => clock.now);

        // Ownership marker stays intact while normal restore sync still works
        expect(loadSyncMeta(env.storage, 'alice').collections.tournaments.legacyDeclined).toEqual(['legacy-t1']);
        if (syncBeforeDelete) {
          clock.now += 1000;
          expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');
          expect((await store.get('tournaments', 'alice', 'legacy-t1'))?.name).toBe('Alice Restored Copy');
        }

        // Alice deletes her restored account copy and completes a sync pass
        clock.now += 1000;
        deleteTournament('legacy-t1', 'alice');
        recordLocalChange(accountSyncDeps(env.storage, store, 'alice', clock), 'tournaments', ['legacy-t1']);
        clock.now += 1000;
        expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');
        expect(await store.get('tournaments', 'alice', 'legacy-t1')).toBeNull();
        expect(loadSyncMeta(env.storage, 'alice').collections.tournaments.legacyDeclined).toEqual(['legacy-t1']);

        // Bob must never see, offer, import, or upload Alice's declined legacy guest record
        expect(idsOwnedByOtherUsers(env.storage, 'bob', 'tournaments').has('legacy-t1')).toBe(true);
        expect(hiddenGuestIdsForUser(env.storage, 'bob', 'tournaments').has('legacy-t1')).toBe(true);
        expect(loadVisibleTournaments('bob').map((t) => t.id)).toEqual(['guest-t1']);

        const bob = accountSyncDeps(env.storage, store, 'bob', clock);
        expect(importCandidateIds(bob, 'tournaments')).toEqual(['guest-t1']);
        expect(importAll(bob)).toBe(true);
        expect(await runSyncPass(bob)).toBe('synced');
        expect(await store.get('tournaments', 'bob', 'legacy-t1')).toBeNull();
        expect((await store.get('tournaments', 'bob', 'guest-t1'))?.name).toBe('Unrelated Guest Cup');

        env.cleanup();
        activeCleanup = null;
      }
    }
  });

  test('restoring a backup over an earlier-build localOnly decline under importChoice imported promotes its owner marker', async () => {
    const env = installStorageEnv();
    activeCleanup = env.cleanup;

    const clock = { now: T0 };
    const store = createMemorySyncStore(() => new Date(clock.now));

    const legacyOriginal = tournamentData('legacy-t1', 'Alice Older Decline');
    const guestOther = tournamentData('guest-t1', 'Unrelated Guest Cup');
    env.storage.setItem(STORAGE_KEY, JSON.stringify([legacyOriginal, guestOther]));
    env.storage.setItem(PLAYER_LISTS_STORAGE_KEY, JSON.stringify([]));

    const aliceMeta = emptySyncMeta();
    aliceMeta.importChoice = 'imported';
    aliceMeta.collections.tournaments.localOnly = ['legacy-t1'];
    saveSyncMeta(env.storage, 'alice', aliceMeta);

    const backup: BackupData = {
      version: 1,
      exportedAt: new Date(clock.now).toISOString(),
      appName: 'bracket-maker',
      data: {
        tournaments: [tournamentData('legacy-t1', 'Restored Copy') as BackupData['data']['tournaments'][number]],
        playerLists: [],
      },
    };
    restoreBackup(backup, 'merge', 'alice', () => clock.now);
    expect(loadSyncMeta(env.storage, 'alice').collections.tournaments.legacyDeclined).toEqual(['legacy-t1']);

    clock.now += 1000;
    expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');
    expect((await store.get('tournaments', 'alice', 'legacy-t1'))?.name).toBe('Restored Copy');

    clock.now += 1000;
    deleteTournament('legacy-t1', 'alice');
    recordLocalChange(accountSyncDeps(env.storage, store, 'alice', clock), 'tournaments', ['legacy-t1']);
    clock.now += 1000;
    expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');

    const bob = accountSyncDeps(env.storage, store, 'bob', clock);
    expect(importCandidateIds(bob, 'tournaments')).toEqual(['guest-t1']);
    expect(importAll(bob)).toBe(true);
    expect(await runSyncPass(bob)).toBe('synced');
    expect(await store.get('tournaments', 'bob', 'legacy-t1')).toBeNull();
    expect((await store.get('tournaments', 'bob', 'guest-t1'))?.name).toBe('Unrelated Guest Cup');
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

  test('clamps over-long tournament, player, and player-list names during backup parse and restore', async () => {
    const env = installStorageEnv();
    activeCleanup = env.cleanup;

    const clock = { now: T0 };
    const store = createMemorySyncStore(() => new Date(clock.now));

    const overTournament = tournamentData('t-long', `${'T'.repeat(MAX_NAME_LENGTH - 1)}🏆extra`, {
      players: [
        { id: 'p1', name: 'P'.repeat(MAX_NAME_LENGTH + 40), seed: 1 },
        { id: 'p2', name: 'Bob', seed: 2 },
      ],
    });
    const overList = {
      ...playerListData('l-long', 'L'.repeat(MAX_NAME_LENGTH + 35)),
      players: [{ name: `${'Q'.repeat(MAX_NAME_LENGTH - 1)}😀end` }, { name: 'Ann' }],
    };

    const rawBackup = {
      version: 1,
      exportedAt: new Date(T0).toISOString(),
      appName: 'bracket-maker',
      data: {
        tournaments: [overTournament],
        playerLists: [overList],
      },
    };

    const parsed = parseBackupFile(JSON.stringify(rawBackup));
    expect(parsed.data.tournaments[0].name).toBe('T'.repeat(MAX_NAME_LENGTH - 1));
    expect(parsed.data.tournaments[0].players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));
    expect(parsed.data.playerLists[0].name).toBe('L'.repeat(MAX_NAME_LENGTH));
    expect(parsed.data.playerLists[0].players[0].name).toBe('Q'.repeat(MAX_NAME_LENGTH - 1));

    // Also test restoreBackup directly with unclamped BackupData in both replace and merge modes
    restoreBackup(rawBackup as unknown as BackupData, 'replace', 'alice', () => clock.now);
    const storedTournaments = JSON.parse(
      env.storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]'
    ) as Array<{ id: string; name: string; players: Array<{ name: string }> }>;
    const storedLists = JSON.parse(
      env.storage.getItem(storageKeyFor('player-lists', 'alice')) ?? '[]'
    ) as Array<{ id: string; name: string; players: Array<{ name: string }> }>;
    expect(storedTournaments[0].name).toBe('T'.repeat(MAX_NAME_LENGTH - 1));
    expect(storedTournaments[0].players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));
    expect(storedLists[0].name).toBe('L'.repeat(MAX_NAME_LENGTH));
    expect(storedLists[0].players[0].name).toBe('Q'.repeat(MAX_NAME_LENGTH - 1));

    // Restored clamped records sync to cloud cleanly
    clock.now += 1000;
    expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');
    const serverT = await store.get('tournaments', 'alice', 't-long');
    const serverL = await store.get('player-lists', 'alice', 'l-long');
    expect(serverT?.name).toBe('T'.repeat(MAX_NAME_LENGTH - 1));
    expect((serverT?.data as { players: Array<{ name: string }> }).players[0].name).toBe('P'.repeat(MAX_NAME_LENGTH));
    expect(serverL?.name).toBe('L'.repeat(MAX_NAME_LENGTH));
    expect((serverL?.data as { players: Array<{ name: string }> }).players[0].name).toBe('Q'.repeat(MAX_NAME_LENGTH - 1));

    // Merge mode clamps newly merged entries as well
    const mergedBackup = {
      version: 1,
      exportedAt: new Date(clock.now).toISOString(),
      appName: 'bracket-maker',
      data: {
        tournaments: [tournamentData('t-merge-long', 'M'.repeat(MAX_NAME_LENGTH + 25))],
        playerLists: [playerListData('l-merge-long', 'N'.repeat(MAX_NAME_LENGTH + 25))],
      },
    };
    restoreBackup(mergedBackup as unknown as BackupData, 'merge', 'alice', () => clock.now + 1000);
    const mergedTournaments = JSON.parse(
      env.storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]'
    ) as Array<{ id: string; name: string }>;
    const mergedLists = JSON.parse(
      env.storage.getItem(storageKeyFor('player-lists', 'alice')) ?? '[]'
    ) as Array<{ id: string; name: string }>;
    expect(mergedTournaments.find((t) => t.id === 't-merge-long')?.name).toBe('M'.repeat(MAX_NAME_LENGTH));
    expect(mergedLists.find((l) => l.id === 'l-merge-long')?.name).toBe('N'.repeat(MAX_NAME_LENGTH));
  });

  test('merge restore rebases untouched legacy over-long tracked records instead of marking them dirty', async () => {
    const env = installStorageEnv();
    activeCleanup = env.cleanup;

    const clock = { now: T0 };
    const store = createMemorySyncStore(() => new Date(clock.now));

    const legacyT = tournamentData('t-legacy', 'L'.repeat(MAX_NAME_LENGTH + 40));
    const legacyL = playerListData('l-legacy', 'R'.repeat(MAX_NAME_LENGTH + 40));
    const rowT = await store.insert('tournaments', 'alice', {
      id: legacyT.id,
      name: legacyT.name.slice(0, MAX_NAME_LENGTH),
      data: legacyT,
    });
    const rowL = await store.insert('player-lists', 'alice', {
      id: legacyL.id,
      name: legacyL.name.slice(0, MAX_NAME_LENGTH),
      data: legacyL,
    });

    env.storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([legacyT]));
    env.storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([legacyL]));
    const meta = emptySyncMeta();
    meta.collections.tournaments.tracked['t-legacy'] = {
      version: rowT!.version,
      createdAt: rowT!.createdAt,
      hash: hashRecord(legacyT),
    };
    meta.collections['player-lists'].tracked['l-legacy'] = {
      version: rowL!.version,
      createdAt: rowL!.createdAt,
      hash: hashRecord(legacyL),
    };
    saveSyncMeta(env.storage, 'alice', meta);

    // Another device updates both records at T0 + 1000
    clock.now = T0 + 1000;
    await store.update(
      'tournaments',
      'alice',
      { id: 't-legacy', name: 'Cloud Updated Cup', data: tournamentData('t-legacy', 'Cloud Updated Cup'), editedAt: new Date(clock.now) },
      { version: rowT!.version, createdAt: rowT!.createdAt }
    );
    await store.update(
      'player-lists',
      'alice',
      { id: 'l-legacy', name: 'Cloud Updated Roster', data: playerListData('l-legacy', 'Cloud Updated Roster'), editedAt: new Date(clock.now) },
      { version: rowL!.version, createdAt: rowL!.createdAt }
    );

    // Merge-restore an unrelated record at T0 + 2000
    clock.now = T0 + 2000;
    const backup: BackupData = {
      version: 1,
      exportedAt: new Date(clock.now).toISOString(),
      appName: 'bracket-maker',
      data: {
        tournaments: [tournamentData('t-new', 'Merged Cup') as BackupData['data']['tournaments'][number]],
        playerLists: [playerListData('l-new', 'Merged Roster') as BackupData['data']['playerLists'][number]],
      },
    };
    restoreBackup(backup, 'merge', 'alice', () => clock.now);

    const afterMerge = loadSyncMeta(env.storage, 'alice');
    expect(afterMerge.collections.tournaments.changes['t-legacy']).toBeUndefined();
    expect(afterMerge.collections['player-lists'].changes['l-legacy']).toBeUndefined();

    // Sync pulls the newer cloud updates instead of overwriting them
    clock.now = T0 + 3000;
    expect(await runSyncPass(accountSyncDeps(env.storage, store, 'alice', clock))).toBe('synced');
    expect((await store.get('tournaments', 'alice', 't-legacy'))?.name).toBe('Cloud Updated Cup');
    expect((await store.get('player-lists', 'alice', 'l-legacy'))?.name).toBe('Cloud Updated Roster');
    expect((await store.get('tournaments', 'alice', 't-new'))?.name).toBe('Merged Cup');
    expect((await store.get('player-lists', 'alice', 'l-new'))?.name).toBe('Merged Roster');
  });

  test('preserves unreadable future-format entries across backup export, empty merge restore, and collection writes', () => {
    const env = installStorageEnv();
    activeCleanup = env.cleanup;

    const futureTournament = {
      id: 'future-t1',
      name: 'Future Format Cup',
      format: 'ladder-v2',
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: null,
    };
    const futureList = {
      id: 'future-l1',
      name: 'Future Roster',
      members: ['Alice', 'Bob'],
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const validT = tournamentData('t-valid', 'Valid Cup');
    const validL = playerListData('l-valid', 'Valid Roster');

    env.storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([futureTournament, null, validT]));
    env.storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([futureList, null, validL]));

    // Typed loaders omit null and unreadable future-format entries
    expect(loadTournaments('alice').map((t) => t.id)).toEqual(['t-valid']);
    expect(loadVisibleTournaments('alice').map((t) => t.id)).toEqual(['t-valid']);
    expect(loadPlayerLists('alice').map((l) => l.id)).toEqual(['l-valid']);
    expect(loadVisiblePlayerLists('alice').map((l) => l.id)).toEqual(['l-valid']);

    // Backup export includes unreadable future-format entries and omits null
    const exported = JSON.parse(exportFullBackup('alice')) as {
      data: { tournaments: Array<{ id?: string }>; playerLists: Array<{ id?: string }> };
    };
    expect(exported.data.tournaments.map((t) => t.id)).toEqual(['future-t1', 't-valid']);
    expect(exported.data.playerLists.map((l) => l.id)).toEqual(['future-l1', 'l-valid']);

    // Empty merge restore preserves unreadable future-format entries in storage
    const emptyBackup: BackupData = {
      version: 1,
      exportedAt: new Date(T0).toISOString(),
      appName: 'bracket-maker',
      data: { tournaments: [], playerLists: [] },
    };
    restoreBackup(emptyBackup, 'merge', 'alice', () => T0);

    const tournamentsAfterMerge = JSON.parse(
      env.storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]'
    ) as Array<Record<string, unknown> | null>;
    const listsAfterMerge = JSON.parse(
      env.storage.getItem(storageKeyFor('player-lists', 'alice')) ?? '[]'
    ) as Array<Record<string, unknown> | null>;
    expect(tournamentsAfterMerge.some((e) => e?.id === 'future-t1')).toBe(true);
    expect(listsAfterMerge.some((e) => e?.id === 'future-l1')).toBe(true);

    // saveTournament / deleteTournament / savePlayerList / deletePlayerList preserve unreadable entries
    const extraT = tournamentData('t-extra', 'Extra Cup');
    saveTournament(
      {
        ...(extraT as unknown as Parameters<typeof saveTournament>[0]),
        createdAt: new Date(extraT.createdAt),
        completedAt: null,
      },
      'alice'
    );
    deleteTournament('t-extra', 'alice');
    expect(
      (JSON.parse(env.storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]') as Array<{ id?: string } | null>).some(
        (e) => e?.id === 'future-t1'
      )
    ).toBe(true);

    expect(
      savePlayerList(
        {
          id: 'l-extra',
          name: 'Extra Roster',
          players: [{ name: 'Zed' }],
          createdAt: new Date(T0),
          updatedAt: new Date(T0),
        },
        'alice'
      )
    ).toBe(true);
    deletePlayerList('l-extra', 'alice');
    expect(
      (JSON.parse(env.storage.getItem(storageKeyFor('player-lists', 'alice')) ?? '[]') as Array<{ id?: string } | null>).some(
        (e) => e?.id === 'future-l1'
      )
    ).toBe(true);
  });
});
