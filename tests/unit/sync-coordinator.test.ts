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
import { hashRecord } from '@/lib/sync/hash';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { loadSyncMeta, syncMetaKey, type MetaStorage } from '@/lib/sync/meta';
import { serializeTournament, tournamentsFromRecords } from '@/lib/sync/local-data';
import type { LocalCollection } from '@/lib/sync/runner';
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
