import { describe, expect, test } from 'bun:test';
import {
  applyRememberedChoice,
  importAll,
  importOffer,
  keepLocal,
  recordLocalChange,
  runSyncPass,
  syncedTournamentIds,
  type SyncSessionDeps,
} from '@/lib/sync/coordinator';
import { emptyCollectionState } from '@/lib/sync/engine';
import { hashRecord } from '@/lib/sync/hash';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { loadSyncMeta, syncMetaKey, type MetaStorage } from '@/lib/sync/meta';
import { serializeTournament, tournamentsFromRecords } from '@/lib/sync/local-data';
import type { LocalCollection, SyncApi } from '@/lib/sync/runner';
import type { SyncCollection } from '@/lib/sync/types';
import { inProcessApi, playerListData, tournamentData } from './helpers/sync';

// WCP bm-8: per-user sync bookkeeping lives in localStorage and is shared by the user's
// tabs; passes take turns. (Codex BM-8 review, second pass.)

const T0 = Date.parse('2026-11-29T10:00:00.000Z');

function memoryStorage(): MetaStorage & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    get length() {
      return data.size;
    },
    key: (index) => [...data.keys()][index] ?? null,
  };
}

/** One browser: shared localStorage (bookkeeping and data) and one lock for the user's tabs. */
function browser() {
  const storage = memoryStorage();
  const tournaments = new Map<string, unknown>();
  const lists = new Map<string, unknown>();
  const collection = (items: Map<string, unknown>, kind: SyncCollection): LocalCollection => ({
    read: () => [...items].map(([id, data]) => ({ id, data })),
    apply({ upsert, remove }) {
      const rejected: string[] = [];
      if (kind === 'tournaments') {
        const { tournaments: valid, rejected: bad } = tournamentsFromRecords(upsert);
        for (const t of valid) items.set(t.id, serializeTournament(t));
        rejected.push(...bad);
      } else {
        for (const record of upsert) items.set(record.id, record.data);
      }
      for (const id of remove) items.delete(id);
      return { rejected };
    },
  });
  const locals = { tournaments: collection(tournaments, 'tournaments'), 'player-lists': collection(lists, 'player-lists') };
  let queue: Promise<unknown> = Promise.resolve();
  const withLock = <T,>(pass: () => Promise<T>): Promise<T> => {
    const run = queue.then(pass, pass);
    queue = run.catch(() => undefined);
    return run;
  };
  return { storage, tournaments, lists, locals, withLock };
}

const clock = { now: T0 };

/** A signed-in tab of `b` for `userId`; its baseline is what the browser held when it opened. */
function tab(b: ReturnType<typeof browser>, store: ReturnType<typeof createMemorySyncStore>, userId = 'alice'): SyncSessionDeps {
  return {
    storage: b.storage,
    userId,
    api: inProcessApi({ getUserId: async () => userId, getStore: () => store }, userId),
    locals: b.locals,
    baseline: { tournaments: new Set(b.tournaments.keys()), 'player-lists': new Set(b.lists.keys()) },
    now: () => clock.now,
    isActive: () => true,
    withLock: b.withLock,
  };
}

describe('two signed-in tabs', () => {
  test('a delete made in one tab is honoured by the other tab’s pass, not undone', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const tabA = tab(b, store);
    const tabB = tab(b, store);
    b.tournaments.set('t1', tournamentData('t1'));
    recordLocalChange(tabA, 'tournaments');
    expect(await runSyncPass(tabA)).toBe('synced');
    expect(await store.get('tournaments', 'alice', 't1')).not.toBeNull();

    // Tab A deletes; tab B syncs before tab A's debounced pass
    clock.now += 1000;
    b.tournaments.delete('t1');
    recordLocalChange(tabA, 'tournaments', ['t1']);
    expect(await runSyncPass(tabB)).toBe('synced');
    expect(b.tournaments.has('t1')).toBe(false);
    expect(await store.get('tournaments', 'alice', 't1')).toBeNull();
    expect(await runSyncPass(tabA)).toBe('synced');
    expect(b.tournaments.has('t1')).toBe(false);
  });

  test('records created in one tab upload from either tab, and passes take turns', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const tabA = tab(b, store);
    const tabB = tab(b, store);
    b.tournaments.set('n1', tournamentData('n1'));
    recordLocalChange(tabA, 'tournaments');
    b.lists.set('l1', playerListData('l1'));
    recordLocalChange(tabB, 'player-lists');
    // Both tabs start a pass at once: they run one after the other and both records upload once
    const outcomes = await Promise.all([runSyncPass(tabA), runSyncPass(tabB)]);
    expect(outcomes).toEqual(['synced', 'synced']);
    expect((await store.get('tournaments', 'alice', 'n1'))?.version).toBe(1);
    expect((await store.get('player-lists', 'alice', 'l1'))?.version).toBe(1);
    expect(syncedTournamentIds(tabA)).toEqual(new Set(['n1']));
    expect(syncedTournamentIds(tabB)).toEqual(new Set(['n1']));
  });
});

/**
 * `api` that runs `hook` once while the first `method` request is in flight: after the
 * server answered but before the answer arrives, or (`beforeServer`) before the server reads.
 */
function whileFirst(api: SyncApi, method: 'list' | 'put', hook: () => Promise<void> | void, beforeServer = false): SyncApi {
  let done = false;
  const around = async <T,>(request: () => Promise<T>): Promise<T> => {
    const first = !done;
    done = true;
    if (first && beforeServer) await hook();
    const result = await request();
    if (first && !beforeServer) await hook();
    return result;
  };
  if (method === 'list') return { ...api, list: (collection) => around(() => api.list(collection)) };
  return { ...api, put: (...args) => around(() => api.put(...args)) };
}

const nameOf = (data: unknown) => (data as { name?: string } | undefined)?.name;

describe('local changes noted while a pass is in flight (Codex PR #7 review)', () => {
  test('an edit made while the list request is in flight is planned with its own time, not overwritten', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const t = tab(b, store);
    b.tournaments.set('t1', tournamentData('t1', 'original'));
    recordLocalChange(t, 'tournaments');
    expect(await runSyncPass(t)).toBe('synced');
    const row = await store.get('tournaments', 'alice', 't1');

    // Another device saves an edit
    clock.now += 1000;
    const other = { id: 't1', name: 'x', data: tournamentData('t1', 'other device (older)'), editedAt: new Date(clock.now) };
    await store.update('tournaments', 'alice', other, row!);

    // This tab lists; while the list is in flight the user edits t1 here, later than the other device
    clock.now += 1000;
    const racing = {
      ...t,
      api: whileFirst(t.api, 'list', () => {
        b.tournaments.set('t1', tournamentData('t1', 'edited during the list (newer)'));
        recordLocalChange(t, 'tournaments');
      }),
    };
    expect(await runSyncPass(racing)).toBe('synced');
    expect(nameOf(b.tournaments.get('t1'))).toBe('edited during the list (newer)');
    const after = await store.get('tournaments', 'alice', 't1');
    expect(nameOf(after?.data)).toBe('edited during the list (newer)');
    expect(after?.version).toBe(3);
    // The upload settled the edit: no note is left to compete again
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments.changes).toEqual({});
  });

  test('that edit competes with the time it was made, not the time the list returned', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const t = tab(b, store);
    b.tournaments.set('t1', tournamentData('t1', 'original'));
    recordLocalChange(t, 'tournaments');
    expect(await runSyncPass(t)).toBe('synced');
    const row = await store.get('tournaments', 'alice', 't1');

    // After the list is sent: the user edits here, then another device saves a later edit, then the server reads
    clock.now += 1000;
    const racing = {
      ...t,
      api: whileFirst(
        t.api,
        'list',
        async () => {
          b.tournaments.set('t1', tournamentData('t1', 'edited here (older)'));
          recordLocalChange(t, 'tournaments');
          clock.now += 500;
          const other = { id: 't1', name: 'x', data: tournamentData('t1', 'other device (newer)'), editedAt: new Date(clock.now) };
          await store.update('tournaments', 'alice', other, row!);
          clock.now += 500;
        },
        true
      ),
    };
    expect(await runSyncPass(racing)).toBe('synced');
    expect(nameOf((await store.get('tournaments', 'alice', 't1'))?.data)).toBe('other device (newer)');
    expect(nameOf(b.tournaments.get('t1'))).toBe('other device (newer)');
  });

  test('a new record deleted while its first upload is in flight stays deleted', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const t = tab(b, store);
    b.tournaments.set('n1', tournamentData('n1'));
    recordLocalChange(t, 'tournaments');
    const racing = {
      ...t,
      api: whileFirst(t.api, 'put', () => {
        b.tournaments.delete('n1');
        recordLocalChange(t, 'tournaments', ['n1']);
      }),
    };
    expect(await runSyncPass(racing)).toBe('synced');
    expect(await store.get('tournaments', 'alice', 'n1')).not.toBeNull(); // the upload landed

    // The next pass deletes it from the account instead of downloading it again
    clock.now += 1000;
    expect(await runSyncPass(t)).toBe('synced');
    expect(b.tournaments.has('n1')).toBe(false);
    expect(await store.get('tournaments', 'alice', 'n1')).toBeNull();
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments).toEqual(emptyCollectionState());
  });

  test('that delete survives other changes noted before the upload returns', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const t = tab(b, store);
    b.tournaments.set('n1', tournamentData('n1'));
    recordLocalChange(t, 'tournaments');
    const racing = {
      ...t,
      api: whileFirst(t.api, 'put', () => {
        b.tournaments.delete('n1');
        recordLocalChange(t, 'tournaments', ['n1']);
        b.tournaments.set('n2', tournamentData('n2'));
        recordLocalChange(t, 'tournaments');
      }),
    };
    expect(await runSyncPass(racing)).toBe('synced');
    clock.now += 1000;
    expect(await runSyncPass(t)).toBe('synced');
    expect(b.tournaments.has('n1')).toBe(false);
    expect(await store.get('tournaments', 'alice', 'n1')).toBeNull();
    expect(await store.get('tournaments', 'alice', 'n2')).not.toBeNull();
  });

  test('deleting a pending record that never uploaded leaves no bookkeeping behind', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const t = tab(b, store);
    b.tournaments.set('n1', tournamentData('n1'));
    recordLocalChange(t, 'tournaments');
    b.tournaments.delete('n1');
    recordLocalChange(t, 'tournaments', ['n1']);
    expect(await runSyncPass(t)).toBe('synced');
    expect(store.rows.size).toBe(0);
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments).toEqual(emptyCollectionState());
  });
});

describe('import choice', () => {
  test('offers guest records, uploads them after Import, and never offers records made while signed in', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    b.tournaments.set('guest', tournamentData('guest'));
    const t = tab(b, store);
    b.tournaments.set('fresh', tournamentData('fresh'));
    recordLocalChange(t, 'tournaments');
    expect(importOffer(t)).toEqual({ tournaments: 1, playerLists: 0 });
    await runSyncPass(t);
    expect(await store.get('tournaments', 'alice', 'guest')).toBeNull();
    expect(await store.get('tournaments', 'alice', 'fresh')).not.toBeNull();
    importAll(t);
    expect(importOffer(t)).toBeNull();
    await runSyncPass(t);
    expect(await store.get('tournaments', 'alice', 'guest')).not.toBeNull();
  });

  test('Keep on this device is remembered, including for guest records from later sessions', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    b.tournaments.set('guest', tournamentData('guest'));
    const first = tab(b, store);
    keepLocal(first);
    expect(importOffer(first)).toBeNull();
    await runSyncPass(first);
    expect(store.rows.size).toBe(0);

    // Signed out, more guest data, signed in again
    b.tournaments.set('later', tournamentData('later'));
    const second = tab(b, store);
    applyRememberedChoice(second);
    expect(importOffer(second)).toBeNull();
    await runSyncPass(second);
    expect(store.rows.size).toBe(0);
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments.localOnly.sort()).toEqual(['guest', 'later']);
  });
});

describe('bookkeeping saved by the first BM-8 build', () => {
  test('keeps tracked records without createdAt, so an offline edit made then still uploads', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const original = tournamentData('t1', 'original');
    await store.insert('tournaments', 'alice', { id: 't1', name: 'original', data: original });
    const b = browser();
    // Edited offline under the old build: tracked { version, hash }, changedAt { id: time }
    b.tournaments.set('t1', tournamentData('t1', 'offline edit'));
    b.storage.setItem(
      syncMetaKey('alice'),
      JSON.stringify({
        importChoice: 'imported',
        collections: {
          tournaments: { tracked: { t1: { version: 1, hash: hashRecord(original) } }, changedAt: { t1: clock.now }, localOnly: [] },
          'player-lists': { tracked: {}, changedAt: {}, localOnly: [] },
        },
      })
    );
    const t = tab(b, store);
    const meta = loadSyncMeta(b.storage, 'alice');
    expect(meta.collections.tournaments.tracked.t1).toMatchObject({ version: 1, createdAt: '' });
    expect(meta.collections.tournaments.changes.t1).toEqual({ at: clock.now, hash: '' });

    clock.now += 1000;
    expect(await runSyncPass(t)).toBe('synced');
    const row = await store.get('tournaments', 'alice', 't1');
    expect((row?.data as { name: string }).name).toBe('offline edit');
    expect(row?.version).toBe(2);
    // The real createdAt is recorded from then on
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments.tracked.t1.createdAt).toBe(row?.createdAt);
  });
});
