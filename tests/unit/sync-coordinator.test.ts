import { describe, expect, test } from 'bun:test';
import {
  applyRememberedChoice,
  importAll,
  importCandidateIds,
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
import {
  contentHeldByOtherUsers,
  emptySyncMeta,
  hiddenGuestIdsForUser,
  idsOwnedByOtherUsers,
  loadSyncMeta,
  saveSyncMeta,
  syncMetaKey,
  type MetaStorage,
} from '@/lib/sync/meta';
import {
  localPlayerListsFor,
  migrateLegacyAccountStorage,
  readLocalPlayerLists,
  readLocalTournaments,
  serializeTournament,
  tournamentsFromRecords,
} from '@/lib/sync/local-data';
import { savePlayerList, saveTournament, storageKeyFor } from '@/lib/storage';
import type { LocalCollection, SyncApi } from '@/lib/sync/runner';
import type { SyncCollection } from '@/lib/sync/types';
import { MAX_NAME_LENGTH, MAX_PLAYER_LIST_PLAYERS } from '@/lib/validators';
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
      return { rejected, saved: true };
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
 * The hook gets the record id of a get or put.
 */
function whileFirst(
  api: SyncApi,
  method: 'list' | 'get' | 'put',
  hook: (id?: string) => Promise<void> | void,
  beforeServer = false
): SyncApi {
  let done = false;
  const around = async <T,>(request: () => Promise<T>, id?: string): Promise<T> => {
    const first = !done;
    done = true;
    if (first && beforeServer) await hook(id);
    const result = await request();
    if (first && !beforeServer) await hook(id);
    return result;
  };
  if (method === 'list') return { ...api, list: (collection) => around(() => api.list(collection)) };
  if (method === 'get') return { ...api, get: (collection, id) => around(() => api.get(collection, id), id) };
  return { ...api, put: (...args) => around(() => api.put(...args), args[1]) };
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

/** Save an edit to `id` from another device of `user`, made at the clock's time. */
async function editElsewhere(store: ReturnType<typeof createMemorySyncStore>, id: string, name: string, user = 'alice') {
  const row = await store.get('tournaments', user, id);
  const write = { id, name: 'x', data: tournamentData(id, name), editedAt: new Date(clock.now) };
  expect(await store.update('tournaments', user, write, row!)).not.toBeNull();
}

describe('edits made after a pass planned its actions (Codex PR #7 second review)', () => {
  test('a record edited while an earlier download is in flight is not overwritten by its own download', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const t = tab(b, store);
    b.tournaments.set('t1', tournamentData('t1', 'original'));
    b.tournaments.set('t2', tournamentData('t2', 'original'));
    recordLocalChange(t, 'tournaments');
    expect(await runSyncPass(t)).toBe('synced');

    // Another device edits both, so this tab's next pass plans two downloads
    clock.now += 1000;
    await editElsewhere(store, 't1', 'other device');
    await editElsewhere(store, 't2', 'other device (older)');

    // While the first download is in flight the user edits the other record here, later
    clock.now += 1000;
    let edited = '';
    const racing = {
      ...t,
      api: whileFirst(t.api, 'get', (first) => {
        edited = first === 't1' ? 't2' : 't1';
        b.tournaments.set(edited, tournamentData(edited, 'edited during a download (newer)'));
        recordLocalChange(t, 'tournaments');
      }),
    };
    expect(await runSyncPass(racing)).toBe('synced');
    expect(nameOf(b.tournaments.get(edited))).toBe('edited during a download (newer)');

    // The edit's own pass uploads it: it is the latest edit
    clock.now += 1000;
    expect(await runSyncPass(t)).toBe('synced');
    expect(nameOf((await store.get('tournaments', 'alice', edited))?.data)).toBe('edited during a download (newer)');
    expect(nameOf(b.tournaments.get(edited))).toBe('edited during a download (newer)');
  });

  test('a record edited again before its planned upload competes with the latest edit time', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const t = tab(b, store);
    b.tournaments.set('t1', tournamentData('t1', 'original'));
    b.tournaments.set('t2', tournamentData('t2', 'original'));
    recordLocalChange(t, 'tournaments');
    expect(await runSyncPass(t)).toBe('synced');

    // t2 is edited here (an upload is planned); t1 changes elsewhere (a download comes first)
    clock.now += 1000;
    b.tournaments.set('t2', tournamentData('t2', 'edit 1 (oldest)'));
    recordLocalChange(t, 'tournaments');
    clock.now += 1000;
    await editElsewhere(store, 't1', 'other device');

    // During that download another device saves t2, then the user edits t2 here again (latest)
    clock.now += 1000;
    const racing = {
      ...t,
      api: whileFirst(t.api, 'get', async () => {
        await editElsewhere(store, 't2', 'other device (middle)');
        clock.now += 1000;
        b.tournaments.set('t2', tournamentData('t2', 'edit 2 (latest)'));
        recordLocalChange(t, 'tournaments');
      }),
    };
    expect(await runSyncPass(racing)).toBe('synced');
    expect(nameOf(b.tournaments.get('t2'))).toBe('edit 2 (latest)');
    expect(nameOf((await store.get('tournaments', 'alice', 't2'))?.data)).toBe('edit 2 (latest)');
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments.changes).toEqual({});
  });
});

describe('accounts whose records share ids on one browser (Codex PR #7 second review)', () => {
  /** Both accounts hold t1 (say both restored the same backup), each with its own content. */
  async function collidingAccounts() {
    const store = createMemorySyncStore(() => new Date(clock.now));
    await store.insert('tournaments', 'alice', { id: 't1', name: 'x', data: tournamentData('t1', "Alice's copy") });
    await store.insert('tournaments', 'bob', { id: 't1', name: 'x', data: tournamentData('t1', "Bob's copy") });
    return { store, b: browser() };
  }
  const serverName = async (store: ReturnType<typeof createMemorySyncStore>, user: string) =>
    nameOf((await store.get('tournaments', user, 't1'))?.data);

  test("switching accounts A → B → A never uploads B's download into A's row", async () => {
    const { store, b } = await collidingAccounts();
    expect(await runSyncPass(tab(b, store, 'alice'))).toBe('synced');
    expect(nameOf(b.tournaments.get('t1'))).toBe("Alice's copy");

    // Alice signs out, Bob signs in: his copy is downloaded over hers (hers is in her account)
    clock.now += 1000;
    expect(await runSyncPass(tab(b, store, 'bob'))).toBe('synced');
    expect(nameOf(b.tournaments.get('t1'))).toBe("Bob's copy");

    // Alice signs in again; a change event notes local changes before her pass
    clock.now += 1000;
    const alice = tab(b, store, 'alice');
    b.tournaments.set('a2', tournamentData('a2', 'made by Alice'));
    recordLocalChange(alice, 'tournaments');
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments.changes.t1).toBeUndefined();
    expect(await runSyncPass(alice)).toBe('synced');
    expect(await serverName(store, 'alice')).toBe("Alice's copy");
    expect((await store.get('tournaments', 'alice', 't1'))?.version).toBe(1);
    // Her own copy is downloaded back over Bob's
    expect(nameOf(b.tournaments.get('t1'))).toBe("Alice's copy");

    // And Bob's next sign-in gets his back the same way
    clock.now += 1000;
    expect(await runSyncPass(tab(b, store, 'bob'))).toBe('synced');
    expect(nameOf(b.tournaments.get('t1'))).toBe("Bob's copy");
    expect(await serverName(store, 'bob')).toBe("Bob's copy");
    expect((await store.get('tournaments', 'bob', 't1'))?.version).toBe(1);
    expect(await serverName(store, 'alice')).toBe("Alice's copy");
    expect(await store.get('tournaments', 'bob', 'a2')).toBeNull();
  });

  test("an account's edit that hasn't uploaded yet is not downloaded over by the next account", async () => {
    const { store, b } = await collidingAccounts();
    const alice = tab(b, store, 'alice');
    expect(await runSyncPass(alice)).toBe('synced');

    // Alice edits t1 while offline and signs out before it uploads
    clock.now += 1000;
    b.tournaments.set('t1', tournamentData('t1', "Alice's offline edit"));
    recordLocalChange(alice, 'tournaments');

    // Bob's pass leaves her edit alone (and never uploads it)
    clock.now += 1000;
    expect(await runSyncPass(tab(b, store, 'bob'))).toBe('synced');
    expect(nameOf(b.tournaments.get('t1'))).toBe("Alice's offline edit");
    expect(await serverName(store, 'bob')).toBe("Bob's copy");

    // Alice's next sign-in uploads it; Bob's then downloads his own copy
    clock.now += 1000;
    expect(await runSyncPass(tab(b, store, 'alice'))).toBe('synced');
    expect(await serverName(store, 'alice')).toBe("Alice's offline edit");
    clock.now += 1000;
    expect(await runSyncPass(tab(b, store, 'bob'))).toBe('synced');
    expect(nameOf(b.tournaments.get('t1'))).toBe("Bob's copy");
    expect(await serverName(store, 'bob')).toBe("Bob's copy");
    expect((await store.get('tournaments', 'bob', 't1'))?.version).toBe(1);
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

/** A browser with a separate guest working copy and one dedicated working copy per account. */
function scopedBrowser() {
  const storage = memoryStorage();
  const scopes = new Map<string, { tournaments: Map<string, unknown>; lists: Map<string, unknown> }>();
  const scopeFor = (scopeKey: string) => {
    let scope = scopes.get(scopeKey);
    if (!scope) {
      scope = { tournaments: new Map(), lists: new Map() };
      scopes.set(scopeKey, scope);
    }
    return scope;
  };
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
      return { rejected, saved: true };
    },
  });
  let queue: Promise<unknown> = Promise.resolve();
  const withLock = <T,>(pass: () => Promise<T>): Promise<T> => {
    const run = queue.then(pass, pass);
    queue = run.catch(() => undefined);
    return run;
  };
  const localsFor = (scopeKey: string) => {
    const scope = scopeFor(scopeKey);
    return {
      tournaments: collection(scope.tournaments, 'tournaments'),
      'player-lists': collection(scope.lists, 'player-lists'),
    };
  };
  return {
    storage,
    guest: scopeFor('guest'),
    account: (userId: string) => scopeFor(`user:${userId}`),
    tab(store: ReturnType<typeof createMemorySyncStore>, userId: string): SyncSessionDeps {
      const guestScope = scopeFor('guest');
      return {
        storage,
        userId,
        api: inProcessApi({ getUserId: async () => userId, getStore: () => store }, userId),
        locals: localsFor(`user:${userId}`),
        guestLocals: localsFor('guest'),
        baseline: {
          tournaments: new Set(guestScope.tournaments.keys()),
          'player-lists': new Set(guestScope.lists.keys()),
        },
        now: () => clock.now,
        isActive: () => true,
        withLock,
      };
    },
  };
}

function withMatchScore(id: string, name: string, p1Score: number, p2Score: number) {
  const base = tournamentData(id, name);
  return {
    ...base,
    status: 'active',
    matches: [
      {
        id: 'm1',
        round: 1,
        position: 1,
        bracket: 'winners',
        player1Id: 'p1',
        player2Id: 'p2',
        player1Score: p1Score,
        player2Score: p2Score,
        winnerId: p1Score > p2Score ? 'p1' : 'p2',
        isBye: false,
        nextMatchId: null,
        nextMatchPosition: null,
        loserNextMatchId: null,
        loserNextMatchPosition: null,
      },
    ],
  };
}

const scoreOf = (data: unknown) => {
  const m = (data as { matches?: { player1Score?: number; player2Score?: number }[] } | undefined)?.matches?.[0];
  return m ? [m.player1Score, m.player2Score] : null;
};

describe('guest edits and pending record ownership', () => {
  test('a guest score edit on a shared cache leaves the owner cloud score intact after sign-in', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const alice = tab(b, store, 'alice');
    b.tournaments.set('t1', withMatchScore('t1', 'League Night', 3, 1));
    recordLocalChange(alice, 'tournaments');
    expect(await runSyncPass(alice)).toBe('synced');
    expect(scoreOf((await store.get('tournaments', 'alice', 't1'))?.data)).toEqual([3, 1]);

    // Alice signs out; a guest edits the cached score locally (no signed-in change note for Alice)
    clock.now += 1000;
    b.tournaments.set('t1', withMatchScore('t1', 'League Night', 0, 5));

    // Alice signs back in and syncs: her cloud score stays intact and is restored locally
    clock.now += 1000;
    expect(await runSyncPass(tab(b, store, 'alice'))).toBe('synced');
    const serverRow = await store.get('tournaments', 'alice', 't1');
    expect(scoreOf(serverRow?.data)).toEqual([3, 1]);
    expect(serverRow?.version).toBe(1);
    expect(scoreOf(b.tournaments.get('t1'))).toEqual([3, 1]);
  });

  test('separate guest and account working copies keep guest score edits isolated from the owner cloud score', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    // Guest creates a tournament before anyone signs in
    b.guest.tournaments.set('t1', withMatchScore('t1', 'League Night', 0, 0));

    // Alice signs in, imports it to her account copy, scores 3-1, and syncs
    const alice = b.tab(store, 'alice');
    expect(importOffer(alice)).toEqual({ tournaments: 1, playerLists: 0 });
    expect(importAll(alice)).toBe(true);
    expect(await runSyncPass(alice)).toBe('synced');
    clock.now += 1000;
    b.account('alice').tournaments.set('t1', withMatchScore('t1', 'League Night', 3, 1));
    recordLocalChange(alice, 'tournaments');
    expect(await runSyncPass(alice)).toBe('synced');
    expect(scoreOf((await store.get('tournaments', 'alice', 't1'))?.data)).toEqual([3, 1]);

    // Alice signs out; a guest edits the guest working copy to 0-5
    clock.now += 1000;
    b.guest.tournaments.set('t1', withMatchScore('t1', 'League Night', 0, 5));

    // Alice signs back in: her cloud and account score stay 3-1, while guest keeps 0-5
    clock.now += 1000;
    expect(await runSyncPass(b.tab(store, 'alice'))).toBe('synced');
    expect(scoreOf((await store.get('tournaments', 'alice', 't1'))?.data)).toEqual([3, 1]);
    expect(scoreOf(b.account('alice').tournaments.get('t1'))).toEqual([3, 1]);
    expect(scoreOf(b.guest.tournaments.get('t1'))).toEqual([0, 5]);
  });

  test('switching accounts before a first upload keeps the pending record exclusively with its creator (shared cache)', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = browser();
    const alice = tab(b, store, 'alice');

    // Account A creates a tournament while signed in, before any upload occurs
    b.tournaments.set('pending-1', tournamentData('pending-1', "Alice's Pending"));
    recordLocalChange(alice, 'tournaments');

    // Account B signs in and attempts to import local data
    clock.now += 1000;
    const bob = tab(b, store, 'bob');
    expect(importOffer(bob)).toBeNull();
    importAll(bob);
    expect(await runSyncPass(bob)).toBe('synced');
    expect(await store.get('tournaments', 'bob', 'pending-1')).toBeNull();

    // Account A signs back in and completes the upload exclusively to A
    clock.now += 1000;
    expect(await runSyncPass(tab(b, store, 'alice'))).toBe('synced');
    expect(await store.get('tournaments', 'bob', 'pending-1')).toBeNull();
    expect(nameOf((await store.get('tournaments', 'alice', 'pending-1'))?.data)).toBe("Alice's Pending");
  });

  test('switching accounts before a first upload keeps the pending record exclusively with its creator (scoped copies)', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    // Existing guest record in browser
    b.guest.tournaments.set('guest-1', tournamentData('guest-1', 'Guest Bracket'));

    // Account A signs in offline and creates a tournament in A's working copy before first upload
    const alice = b.tab(store, 'alice');
    b.account('alice').tournaments.set('pending-a', tournamentData('pending-a', "Alice's Pending"));
    recordLocalChange(alice, 'tournaments');

    // Account B signs in and imports local guest data
    clock.now += 1000;
    const bob = b.tab(store, 'bob');
    expect(importOffer(bob)).toEqual({ tournaments: 1, playerLists: 0 });
    expect(importAll(bob)).toBe(true);
    expect(await runSyncPass(bob)).toBe('synced');
    expect(await store.get('tournaments', 'bob', 'guest-1')).not.toBeNull();
    expect(await store.get('tournaments', 'bob', 'pending-a')).toBeNull();

    // Account A signs back in and uploads pending-a exclusively to A
    clock.now += 1000;
    expect(await runSyncPass(b.tab(store, 'alice'))).toBe('synced');
    expect(await store.get('tournaments', 'bob', 'pending-a')).toBeNull();
    expect(nameOf((await store.get('tournaments', 'alice', 'pending-a'))?.data)).toBe("Alice's Pending");
  });

  test('an edit made while a new record’s first upload is in flight is kept and uploaded next pass', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();
    const alice = b.tab(store, 'alice');

    const initialTournament = tournamentData('n1', 'Initial tournament');
    const editedTournament = tournamentData('n1', 'Edited during first upload');
    b.account('alice').tournaments.set('n1', initialTournament);
    recordLocalChange(alice, 'tournaments');

    const initialList = playerListData('l1', 'Initial list');
    const editedList = playerListData('l1', 'Edited list during first upload');
    b.account('alice').lists.set('l1', initialList);
    recordLocalChange(alice, 'player-lists');

    // Edit each new record while its first PUT is in flight
    const racing: SyncSessionDeps = {
      ...alice,
      api: {
        ...alice.api,
        put: async (collection, id, data, base, editedAt) => {
          const result = await alice.api.put(collection, id, data, base, editedAt);
          if (collection === 'tournaments' && id === 'n1' && base === null) {
            clock.now += 1000;
            b.account('alice').tournaments.set('n1', editedTournament);
            recordLocalChange(alice, 'tournaments');
          } else if (collection === 'player-lists' && id === 'l1' && base === null) {
            clock.now += 1000;
            b.account('alice').lists.set('l1', editedList);
            recordLocalChange(alice, 'player-lists');
          }
          return result;
        },
      },
    };

    expect(await runSyncPass(racing)).toBe('synced');
    // The first upload tracked the initial hashes, while the in-flight edits remain noted
    expect(nameOf((await store.get('tournaments', 'alice', 'n1'))?.data)).toBe('Initial tournament');
    expect(nameOf((await store.get('player-lists', 'alice', 'l1'))?.data)).toBe('Initial list');
    expect(nameOf(b.account('alice').tournaments.get('n1'))).toBe('Edited during first upload');
    expect(nameOf(b.account('alice').lists.get('l1'))).toBe('Edited list during first upload');

    const afterFirstPass = loadSyncMeta(b.storage, 'alice');
    expect(afterFirstPass.collections.tournaments.changes.n1?.hash).toBe(hashRecord(editedTournament));
    expect(afterFirstPass.collections['player-lists'].changes.l1?.hash).toBe(hashRecord(editedList));

    // The next pass uploads the newer local edits instead of pulling the older server copies over them
    clock.now += 1000;
    expect(await runSyncPass(alice)).toBe('synced');
    expect(nameOf(b.account('alice').tournaments.get('n1'))).toBe('Edited during first upload');
    expect(nameOf(b.account('alice').lists.get('l1'))).toBe('Edited list during first upload');

    const serverTournament = await store.get('tournaments', 'alice', 'n1');
    const serverList = await store.get('player-lists', 'alice', 'l1');
    expect(nameOf(serverTournament?.data)).toBe('Edited during first upload');
    expect(serverTournament?.version).toBe(2);
    expect(nameOf(serverList?.data)).toBe('Edited list during first upload');
    expect(serverList?.version).toBe(2);

    const settled = loadSyncMeta(b.storage, 'alice');
    expect(settled.collections.tournaments.changes).toEqual({});
    expect(settled.collections['player-lists'].changes).toEqual({});
  });

  test('reverting a synced record back to its tracked content while an upload is in flight keeps the revert', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();
    const alice = b.tab(store, 'alice');

    const versionA = tournamentData('t1', 'Version A');
    const versionB = tournamentData('t1', 'Version B');
    const other = tournamentData('t2', 'Other Tournament');

    // Sync initial version A so it is tracked
    b.account('alice').tournaments.set('t1', versionA);
    recordLocalChange(alice, 'tournaments');
    expect(await runSyncPass(alice)).toBe('synced');
    expect(nameOf((await store.get('tournaments', 'alice', 't1'))?.data)).toBe('Version A');

    // Edit 1: change A -> B
    clock.now += 1000;
    b.account('alice').tournaments.set('t1', versionB);
    recordLocalChange(alice, 'tournaments');

    // Pause the upload of B while it is in flight
    let releaseUpload!: () => void;
    let uploadStarted!: () => void;
    const waitUploadStarted = new Promise<void>((resolve) => {
      uploadStarted = resolve;
    });
    const waitReleaseUpload = new Promise<void>((resolve) => {
      releaseUpload = resolve;
    });

    const pausedTab: SyncSessionDeps = {
      ...alice,
      api: {
        ...alice.api,
        put: async (collection, id, data, base, editedAt) => {
          const result = await alice.api.put(collection, id, data, base, editedAt);
          if (collection === 'tournaments' && id === 't1') {
            uploadStarted();
            await waitReleaseUpload;
          }
          return result;
        },
      },
    };

    const firstPass = runSyncPass(pausedTab);
    await waitUploadStarted;

    // Edit 2 while B's upload is paused in flight: restore A, then note an unrelated edit
    clock.now += 1000;
    const revertTime = clock.now;
    b.account('alice').tournaments.set('t1', versionA);
    recordLocalChange(alice, 'tournaments');

    clock.now += 500;
    b.account('alice').tournaments.set('t2', other);
    recordLocalChange(alice, 'tournaments');

    // Complete the upload of B
    releaseUpload();
    expect(await firstPass).toBe('synced');

    // Local copy stays A; tracked hash is B and the explicit revert note for A is preserved
    expect(nameOf(b.account('alice').tournaments.get('t1'))).toBe('Version A');
    expect(nameOf((await store.get('tournaments', 'alice', 't1'))?.data)).toBe('Version B');
    const afterUpload = loadSyncMeta(b.storage, 'alice').collections.tournaments;
    expect(afterUpload.tracked.t1?.hash).toBe(hashRecord(versionB));
    expect(afterUpload.changes.t1).toEqual({ at: revertTime, hash: hashRecord(versionA) });

    // Next sync pass uploads A instead of downloading B over it
    clock.now += 1000;
    expect(await runSyncPass(alice)).toBe('synced');
    expect(nameOf(b.account('alice').tournaments.get('t1'))).toBe('Version A');
    const serverRow = await store.get('tournaments', 'alice', 't1');
    expect(nameOf(serverRow?.data)).toBe('Version A');
    expect(serverRow?.version).toBe(3);
    expect(nameOf((await store.get('tournaments', 'alice', 't2'))?.data)).toBe('Other Tournament');
    expect(loadSyncMeta(b.storage, 'alice').collections.tournaments.changes).toEqual({});
  });

  test('two accounts on the same browser can each upload the same record ID from their own dedicated working copies', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    const aliceTournament = tournamentData('shared-t1', 'Shared Backup Cup');
    const aliceList = playerListData('shared-l1', 'Shared Backup Roster');
    const alicePending = tournamentData('shared-pending', 'Alice Pending Copy');
    const guestOwnedByAlice = tournamentData('guest-owned', 'Guest Copy Owned By Alice');

    // Alice imports a guest record, syncs shared-t1 & shared-l1, and holds shared-pending offline
    b.guest.tournaments.set('guest-owned', guestOwnedByAlice);
    const alice = b.tab(store, 'alice');
    expect(importAll(alice)).toBe(true);
    b.account('alice').tournaments.set('shared-t1', aliceTournament);
    b.account('alice').lists.set('shared-l1', aliceList);
    recordLocalChange(alice, 'tournaments');
    recordLocalChange(alice, 'player-lists');
    expect(await runSyncPass(alice)).toBe('synced');

    b.account('alice').tournaments.set('shared-pending', alicePending);
    recordLocalChange(alice, 'tournaments');

    // Bob restores the same IDs into Bob's dedicated working copy
    clock.now += 1000;
    const bob = b.tab(store, 'bob');
    const bobTournament = tournamentData('shared-t1', 'Shared Backup Cup');
    const bobList = playerListData('shared-l1', 'Shared Backup Roster');
    const bobPending = tournamentData('shared-pending', 'Bob Copy Of Same ID');
    b.account('bob').tournaments.set('shared-t1', bobTournament);
    b.account('bob').tournaments.set('shared-pending', bobPending);
    b.account('bob').lists.set('shared-l1', bobList);

    // Foreign-ID exclusion still applies to shared guest storage (guest-owned is not offered to Bob)
    expect(importOffer(bob)).toBeNull();

    // Bob's own working copy records upload and sync independently to Bob's account
    recordLocalChange(bob, 'tournaments');
    recordLocalChange(bob, 'player-lists');
    expect(await runSyncPass(bob)).toBe('synced');

    expect(nameOf((await store.get('tournaments', 'bob', 'shared-t1'))?.data)).toBe('Shared Backup Cup');
    expect(nameOf((await store.get('tournaments', 'bob', 'shared-pending'))?.data)).toBe('Bob Copy Of Same ID');
    expect(nameOf((await store.get('player-lists', 'bob', 'shared-l1'))?.data)).toBe('Shared Backup Roster');

    // Bob can edit his tracked copy independently even if content matches or differs from Alice's
    clock.now += 1000;
    b.account('bob').tournaments.set('shared-t1', tournamentData('shared-t1', 'Bob Edited Cup'));
    recordLocalChange(bob, 'tournaments');
    expect(await runSyncPass(bob)).toBe('synced');
    expect(nameOf((await store.get('tournaments', 'bob', 'shared-t1'))?.data)).toBe('Bob Edited Cup');
    expect((await store.get('tournaments', 'bob', 'shared-t1'))?.version).toBe(2);

    // Alice's cloud records remain completely separate and unaffected
    expect(nameOf((await store.get('tournaments', 'alice', 'shared-t1'))?.data)).toBe('Shared Backup Cup');
    expect((await store.get('tournaments', 'alice', 'shared-t1'))?.version).toBe(1);
    expect(await store.get('tournaments', 'bob', 'guest-owned')).toBeNull();
  });

  test('unhashed legacy pending records require owner confirmation even when importChoice was already set', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    const guestEdited = withMatchScore('legacy-p1', 'Legacy Pending Cup', 0, 5);
    const unrelatedGuest = tournamentData('guest-other', 'Unrelated Guest Cup');
    const legacyList = playerListData('legacy-l1', 'Legacy Pending Roster');

    b.guest.tournaments.set('legacy-p1', guestEdited);
    b.guest.tournaments.set('guest-other', unrelatedGuest);
    b.guest.lists.set('legacy-l1', legacyList);

    // Put raw guest storage entries in storage so migrateLegacyAccountStorage inspects them
    b.storage.setItem(storageKeyFor('tournaments', null), JSON.stringify([guestEdited, unrelatedGuest]));
    b.storage.setItem(storageKeyFor('player-lists', null), JSON.stringify([legacyList]));

    // Alice previously declined guest import, and had unhashed legacy pending IDs from an older build
    const initialMeta = emptySyncMeta();
    initialMeta.importChoice = 'declined';
    initialMeta.collections.tournaments.pending = ['legacy-p1'];
    initialMeta.collections['player-lists'].pending = ['legacy-l1'];
    saveSyncMeta(b.storage, 'alice', initialMeta);

    // Upgrade migration does not silently copy unhashed legacy pending entries into Alice's account
    expect(migrateLegacyAccountStorage(b.storage, 'alice', () => clock.now)).toEqual({
      tournaments: false,
      playerLists: false,
    });
    expect(b.storage.getItem(storageKeyFor('tournaments', 'alice'))).toBeNull();
    expect(b.storage.getItem(storageKeyFor('player-lists', 'alice'))).toBeNull();

    const alice = b.tab(store, 'alice');
    applyRememberedChoice(alice);

    // Regular guest records respect remembered decline, while legacyPending still prompts Alice
    expect(importOffer(alice)).toEqual({ tournaments: 1, playerLists: 1 });
    expect(await runSyncPass(alice)).toBe('synced');
    expect(await store.get('tournaments', 'alice', 'legacy-p1')).toBeNull();
    expect(await store.get('player-lists', 'alice', 'legacy-l1')).toBeNull();

    // Another account (Bob) never sees Alice's unconfirmed legacy pending records
    const bob = b.tab(store, 'bob');
    expect(importOffer(bob)).toEqual({ tournaments: 1, playerLists: 0 }); // only guest-other
    expect(importAll(bob)).toBe(true);
    expect(await runSyncPass(bob)).toBe('synced');
    expect(await store.get('tournaments', 'bob', 'legacy-p1')).toBeNull();
    expect(await store.get('player-lists', 'bob', 'legacy-l1')).toBeNull();

    // If Alice declines, legacyPending clears without uploading and her declined choice stays intact
    keepLocal(alice);
    expect(importOffer(alice)).toBeNull();
    expect(await runSyncPass(alice)).toBe('synced');
    expect(await store.get('tournaments', 'alice', 'legacy-p1')).toBeNull();
    expect(await store.get('player-lists', 'alice', 'legacy-l1')).toBeNull();
    expect(loadSyncMeta(b.storage, 'alice').importChoice).toBe('declined');

    // Separate scenario: Alice explicitly confirms importing an unhashed legacy pending record
    const confirmMeta = loadSyncMeta(b.storage, 'alice');
    confirmMeta.collections.tournaments.localOnly = confirmMeta.collections.tournaments.localOnly.filter(
      (id) => id !== 'legacy-p1'
    );
    confirmMeta.collections.tournaments.legacyPending = ['legacy-p1'];
    saveSyncMeta(b.storage, 'alice', confirmMeta);

    const aliceConfirm = b.tab(store, 'alice');
    expect(importOffer(aliceConfirm)).toEqual({ tournaments: 1, playerLists: 0 });
    expect(importAll(aliceConfirm)).toBe(true);
    expect(importOffer(aliceConfirm)).toBeNull();
    expect(await runSyncPass(aliceConfirm)).toBe('synced');
    expect(scoreOf((await store.get('tournaments', 'alice', 'legacy-p1'))?.data)).toEqual([0, 5]);
    // Unrelated guest record that Alice previously declined is not swept into her account
    expect(await store.get('tournaments', 'alice', 'guest-other')).toBeNull();
  });

  test('confirming the last legacyPending entry during a failed sync pass still allows upload on the next pass', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    b.guest.tournaments.set('legacy-p1', tournamentData('legacy-p1', 'Legacy Pending Cup'));

    const initialMeta = emptySyncMeta();
    initialMeta.importChoice = 'declined';
    initialMeta.collections.tournaments.legacyPending = ['legacy-p1'];
    saveSyncMeta(b.storage, 'alice', initialMeta);

    const alice = b.tab(store, 'alice');
    expect(importOffer(alice)).toEqual({ tournaments: 1, playerLists: 0 });

    let confirmed = false;
    const failingPass: SyncSessionDeps = {
      ...alice,
      api: {
        ...alice.api,
        list: async (collection) => {
          if (collection === 'tournaments' && !confirmed) {
            confirmed = true;
            expect(importAll(alice)).toBe(true);
            return { ok: false, status: 500 };
          }
          return alice.api.list(collection);
        },
      },
    };

    expect(await runSyncPass(failingPass)).toBe('error');

    const afterFailure = loadSyncMeta(b.storage, 'alice').collections.tournaments;
    expect(afterFailure.pending).toEqual(['legacy-p1']);
    expect(afterFailure.imported).toEqual(['legacy-p1']);
    expect(afterFailure.legacyPending).toBeUndefined();
    expect(importOffer(alice)).toBeNull();

    clock.now += 1000;
    expect(await runSyncPass(alice)).toBe('synced');
    expect(nameOf((await store.get('tournaments', 'alice', 'legacy-p1'))?.data)).toBe('Legacy Pending Cup');
    const settled = loadSyncMeta(b.storage, 'alice').collections.tournaments;
    expect(settled.tracked['legacy-p1']).toBeDefined();
    expect(settled.pending).toEqual([]);
    expect(settled.legacyPending).toBeUndefined();
  });

  test('confirming the last legacyPending entry after action planning during an in-flight pass still uploads on the next pass', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    b.account('alice').tournaments.set('other-t1', tournamentData('other-t1', 'Other Tournament'));
    b.guest.tournaments.set('legacy-p1', tournamentData('legacy-p1', 'Legacy Pending Cup'));

    const initialMeta = emptySyncMeta();
    initialMeta.importChoice = 'declined';
    initialMeta.collections.tournaments.pending = ['other-t1'];
    initialMeta.collections.tournaments.legacyPending = ['legacy-p1'];
    saveSyncMeta(b.storage, 'alice', initialMeta);

    const alice = b.tab(store, 'alice');
    const racing: SyncSessionDeps = {
      ...alice,
      api: whileFirst(alice.api, 'put', () => {
        expect(importAll(alice)).toBe(true);
      }),
    };

    expect(await runSyncPass(racing)).toBe('synced');
    expect(await store.get('tournaments', 'alice', 'other-t1')).not.toBeNull();
    expect(await store.get('tournaments', 'alice', 'legacy-p1')).toBeNull();

    const afterFirst = loadSyncMeta(b.storage, 'alice').collections.tournaments;
    expect(afterFirst.pending).toEqual(['legacy-p1']);
    expect(afterFirst.imported).toEqual(['legacy-p1']);
    expect(afterFirst.legacyPending).toBeUndefined();
    expect(importOffer(alice)).toBeNull();

    clock.now += 1000;
    expect(await runSyncPass(alice)).toBe('synced');
    expect(nameOf((await store.get('tournaments', 'alice', 'legacy-p1'))?.data)).toBe('Legacy Pending Cup');
    const settled = loadSyncMeta(b.storage, 'alice').collections.tournaments;
    expect(settled.tracked['legacy-p1']).toBeDefined();
    expect(settled.pending).toEqual([]);
    expect(settled.legacyPending).toBeUndefined();
  });

  test('declining legacy pending records keeps an owner marker so another account can neither see nor import them while unrelated guest records remain eligible', async () => {
    for (const initialChoice of ['declined', null] as const) {
      const store = createMemorySyncStore(() => new Date(clock.now));
      const b = scopedBrowser();

      const legacyTournament = tournamentData('legacy-t1', 'Alice Legacy Cup');
      const guestTournament = tournamentData('guest-t1', 'Unrelated Guest Cup');
      const legacyList = playerListData('legacy-l1', 'Alice Legacy Roster');
      const guestList = playerListData('guest-l1', 'Unrelated Guest Roster');

      b.guest.tournaments.set('legacy-t1', legacyTournament);
      b.guest.tournaments.set('guest-t1', guestTournament);
      b.guest.lists.set('legacy-l1', legacyList);
      b.guest.lists.set('guest-l1', guestList);
      b.storage.setItem(storageKeyFor('tournaments', null), JSON.stringify([legacyTournament, guestTournament]));
      b.storage.setItem(storageKeyFor('player-lists', null), JSON.stringify([legacyList, guestList]));

      const initialMeta = emptySyncMeta();
      initialMeta.importChoice = initialChoice;
      initialMeta.collections.tournaments.pending = ['legacy-t1'];
      initialMeta.collections['player-lists'].pending = ['legacy-l1'];
      saveSyncMeta(b.storage, 'alice', initialMeta);

      expect(migrateLegacyAccountStorage(b.storage, 'alice', () => clock.now)).toEqual({
        tournaments: false,
        playerLists: false,
      });

      const alice = b.tab(store, 'alice');
      applyRememberedChoice(alice);
      keepLocal(alice);

      const aliceMeta = loadSyncMeta(b.storage, 'alice');
      expect(aliceMeta.collections.tournaments.legacyPending).toBeUndefined();
      expect(aliceMeta.collections['player-lists'].legacyPending).toBeUndefined();
      expect(aliceMeta.collections.tournaments.legacyDeclined).toEqual(['legacy-t1']);
      expect(aliceMeta.collections['player-lists'].legacyDeclined).toEqual(['legacy-l1']);
      expect(importOffer(alice)).toBeNull();
      expect(await runSyncPass(alice)).toBe('synced');
      expect(await store.get('tournaments', 'alice', 'legacy-t1')).toBeNull();
      expect(await store.get('player-lists', 'alice', 'legacy-l1')).toBeNull();

      // Alice still retains local visibility of her declined legacy records
      expect(hiddenGuestIdsForUser(b.storage, 'alice', 'tournaments').has('legacy-t1')).toBe(false);
      expect(hiddenGuestIdsForUser(b.storage, 'alice', 'player-lists').has('legacy-l1')).toBe(false);

      // After Alice signs out, Bob cannot see or import either declined legacy record type,
      // while unrelated guest records remain visible and eligible for Bob.
      expect(idsOwnedByOtherUsers(b.storage, 'bob', 'tournaments').has('legacy-t1')).toBe(true);
      expect(idsOwnedByOtherUsers(b.storage, 'bob', 'tournaments').has('guest-t1')).toBe(false);
      expect(idsOwnedByOtherUsers(b.storage, 'bob', 'player-lists').has('legacy-l1')).toBe(true);
      expect(idsOwnedByOtherUsers(b.storage, 'bob', 'player-lists').has('guest-l1')).toBe(false);

      expect(hiddenGuestIdsForUser(b.storage, 'bob', 'tournaments').has('legacy-t1')).toBe(true);
      expect(hiddenGuestIdsForUser(b.storage, 'bob', 'tournaments').has('guest-t1')).toBe(false);
      expect(hiddenGuestIdsForUser(b.storage, 'bob', 'player-lists').has('legacy-l1')).toBe(true);
      expect(hiddenGuestIdsForUser(b.storage, 'bob', 'player-lists').has('guest-l1')).toBe(false);

      const bob = b.tab(store, 'bob');
      expect(importCandidateIds(bob, 'tournaments')).toEqual(['guest-t1']);
      expect(importCandidateIds(bob, 'player-lists')).toEqual(['guest-l1']);
      expect(importOffer(bob)).toEqual({ tournaments: 1, playerLists: 1 });
      expect(importAll(bob)).toBe(true);
      expect(await runSyncPass(bob)).toBe('synced');

      expect(await store.get('tournaments', 'bob', 'legacy-t1')).toBeNull();
      expect(await store.get('player-lists', 'bob', 'legacy-l1')).toBeNull();
      expect(nameOf((await store.get('tournaments', 'bob', 'guest-t1'))?.data)).toBe('Unrelated Guest Cup');
      expect(nameOf((await store.get('player-lists', 'bob', 'guest-l1'))?.data)).toBe('Unrelated Guest Roster');
    }
  });

  test('runSyncPass surfaces needs-attention across two passes while fetching a rejected cloud record once and syncing sibling collections', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    const badTournament = { id: 't-bad', name: 'Future Cup', format: 'ladder' };
    const goodTournament = tournamentData('t-good', 'Valid Cup');
    const goodList = playerListData('l-good', 'Valid Roster');
    await store.insert('tournaments', 'alice', { id: 't-bad', name: 'Future Cup', data: badTournament });
    await store.insert('tournaments', 'alice', { id: 't-good', name: 'Valid Cup', data: goodTournament });
    await store.insert('player-lists', 'alice', { id: 'l-good', name: 'Valid Roster', data: goodList });

    const aliceBase = b.tab(store, 'alice');
    const getCalls = new Map<string, number>();
    const countingAlice: SyncSessionDeps = {
      ...aliceBase,
      api: {
        ...aliceBase.api,
        get: async (collection, id) => {
          const key = `${collection}/${id}`;
          getCalls.set(key, (getCalls.get(key) ?? 0) + 1);
          return aliceBase.api.get(collection, id);
        },
      },
    };

    expect(await runSyncPass(countingAlice)).toBe('needs-attention');
    expect(getCalls.get('tournaments/t-bad')).toBe(1);
    expect(b.account('alice').tournaments.has('t-good')).toBe(true);
    expect(b.account('alice').lists.has('l-good')).toBe(true);

    // Second pass over the same rejected revision does not re-fetch t-bad, still reports needs-attention,
    // and syncs a newly added sibling player list
    const secondList = {
      ...playerListData('l-second', 'Second Roster'),
      players: Array.from({ length: Math.min(3, MAX_PLAYER_LIST_PLAYERS) }, (_, i) => ({ name: `P${i + 1}` })),
    };
    await store.insert('player-lists', 'alice', { id: 'l-second', name: secondList.name, data: secondList });

    expect(await runSyncPass(countingAlice)).toBe('needs-attention');
    expect(getCalls.get('tournaments/t-bad')).toBe(1);
    expect(b.account('alice').lists.has('l-second')).toBe(true);
  });

  test('treats older-build legacy declines stored only in localOnly under importChoice imported as owned by the declining account while keeping ordinary guest records eligible', async () => {
    const store = createMemorySyncStore(() => new Date(clock.now));
    const b = scopedBrowser();

    const legacyTournament = tournamentData('legacy-old-t1', 'Alice Earlier Declined Cup');
    const guestTournament = tournamentData('guest-t1', 'Unrelated Guest Cup');
    const legacyList = playerListData('legacy-old-l1', 'Alice Earlier Declined Roster');
    const guestList = playerListData('guest-l1', 'Unrelated Guest Roster');

    b.guest.tournaments.set('legacy-old-t1', legacyTournament);
    b.guest.tournaments.set('guest-t1', guestTournament);
    b.guest.lists.set('legacy-old-l1', legacyList);
    b.guest.lists.set('guest-l1', guestList);

    // State produced by earlier builds before legacyDeclined existed: importChoice was
    // 'imported', and declining a legacyPending item wrote its id only into localOnly.
    const aliceMeta = emptySyncMeta();
    aliceMeta.importChoice = 'imported';
    aliceMeta.collections.tournaments.localOnly = ['legacy-old-t1'];
    aliceMeta.collections['player-lists'].localOnly = ['legacy-old-l1'];
    saveSyncMeta(b.storage, 'alice', aliceMeta);

    // Alice still sees her own locally kept legacy records
    expect(hiddenGuestIdsForUser(b.storage, 'alice', 'tournaments').has('legacy-old-t1')).toBe(false);
    expect(hiddenGuestIdsForUser(b.storage, 'alice', 'player-lists').has('legacy-old-l1')).toBe(false);

    // Bob's foreign-record checks exclude Alice's older-build declined legacy records,
    // while keeping unrelated ordinary guest records visible and eligible.
    expect(idsOwnedByOtherUsers(b.storage, 'bob', 'tournaments').has('legacy-old-t1')).toBe(true);
    expect(idsOwnedByOtherUsers(b.storage, 'bob', 'tournaments').has('guest-t1')).toBe(false);
    expect(idsOwnedByOtherUsers(b.storage, 'bob', 'player-lists').has('legacy-old-l1')).toBe(true);
    expect(idsOwnedByOtherUsers(b.storage, 'bob', 'player-lists').has('guest-l1')).toBe(false);

    expect(hiddenGuestIdsForUser(b.storage, 'bob', 'tournaments').has('legacy-old-t1')).toBe(true);
    expect(hiddenGuestIdsForUser(b.storage, 'bob', 'tournaments').has('guest-t1')).toBe(false);
    expect(hiddenGuestIdsForUser(b.storage, 'bob', 'player-lists').has('legacy-old-l1')).toBe(true);
    expect(hiddenGuestIdsForUser(b.storage, 'bob', 'player-lists').has('guest-l1')).toBe(false);

    const heldTournaments = contentHeldByOtherUsers(b.storage, 'bob', 'tournaments');
    const heldLists = contentHeldByOtherUsers(b.storage, 'bob', 'player-lists');
    expect(heldTournaments('legacy-old-t1', hashRecord(legacyTournament))).toBe('unsynced');
    expect(heldTournaments('guest-t1', hashRecord(guestTournament))).toBeNull();
    expect(heldLists('legacy-old-l1', hashRecord(legacyList))).toBe('unsynced');
    expect(heldLists('guest-l1', hashRecord(guestList))).toBeNull();

    const bob = b.tab(store, 'bob');
    expect(importCandidateIds(bob, 'tournaments')).toEqual(['guest-t1']);
    expect(importCandidateIds(bob, 'player-lists')).toEqual(['guest-l1']);
    expect(importOffer(bob)).toEqual({ tournaments: 1, playerLists: 1 });
    expect(importAll(bob)).toBe(true);
    expect(await runSyncPass(bob)).toBe('synced');

    expect(await store.get('tournaments', 'bob', 'legacy-old-t1')).toBeNull();
    expect(await store.get('player-lists', 'bob', 'legacy-old-l1')).toBeNull();
    expect(nameOf((await store.get('tournaments', 'bob', 'guest-t1'))?.data)).toBe('Unrelated Guest Cup');
    expect(nameOf((await store.get('player-lists', 'bob', 'guest-l1'))?.data)).toBe('Unrelated Guest Roster');

    // Ordinary guest records kept local under importChoice === 'declined' remain eligible for other accounts
    const bOrdinary = scopedBrowser();
    bOrdinary.guest.tournaments.set('ordinary-guest', tournamentData('ordinary-guest', 'Ordinary Guest Cup'));
    const carolMeta = emptySyncMeta();
    carolMeta.importChoice = 'declined';
    carolMeta.collections.tournaments.localOnly = ['ordinary-guest'];
    saveSyncMeta(bOrdinary.storage, 'carol', carolMeta);

    expect(idsOwnedByOtherUsers(bOrdinary.storage, 'dave', 'tournaments').has('ordinary-guest')).toBe(false);
    expect(hiddenGuestIdsForUser(bOrdinary.storage, 'dave', 'tournaments').has('ordinary-guest')).toBe(false);
    expect(importCandidateIds(bOrdinary.tab(store, 'dave'), 'tournaments')).toEqual(['ordinary-guest']);
  });

  test('retains rejected cloud revisions in memory per user across passes when saving sync metadata throws', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    const data = new Map<string, string>();
    const metaKey = syncMetaKey('alice');
    let failMetaWrites = true;
    const throwingStorage: Storage = {
      getItem: (key: string) => data.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (failMetaWrites && key === metaKey) {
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
    globals.localStorage = throwingStorage;
    globals.window = {
      localStorage: throwingStorage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    const originalConsoleError = console.error;
    console.error = () => {};

    try {
      const store = createMemorySyncStore(() => new Date(clock.now));
      const overCapRoster = {
        ...playerListData('l-over', 'Oversized Cloud Roster'),
        players: Array.from({ length: MAX_PLAYER_LIST_PLAYERS + 1 }, (_, i) => ({ name: `Player ${i + 1}` })),
      };
      const sibling1 = playerListData('l-good-1', 'Valid Sibling 1');
      await store.insert('player-lists', 'alice', {
        id: 'l-over',
        name: overCapRoster.name,
        data: overCapRoster,
      });
      await store.insert('player-lists', 'alice', {
        id: 'l-good-1',
        name: sibling1.name,
        data: sibling1,
      });

      const baseApi = inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice');
      const getCounts = new Map<string, number>();
      const countingApi: SyncApi = {
        ...baseApi,
        get: async (collection, id) => {
          const key = `${collection}/${id}`;
          getCounts.set(key, (getCounts.get(key) ?? 0) + 1);
          return baseApi.get(collection, id);
        },
      };

      const emptyTournaments: LocalCollection = {
        read: () => [],
        apply: () => ({ rejected: [], saved: true }),
      };

      const makeDeps = (): SyncSessionDeps => ({
        storage: throwingStorage,
        userId: 'alice',
        api: countingApi,
        locals: {
          tournaments: emptyTournaments,
          'player-lists': localPlayerListsFor('alice'),
        },
        guestLocals: {
          tournaments: { read: () => [] },
          'player-lists': { read: () => [] },
        },
        baseline: { tournaments: new Set(), 'player-lists': new Set() },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      });

      // Pass 1: meta persistence throws, over-cap roster is fetched once and rejected, sibling syncs
      expect(await runSyncPass(makeDeps())).toBe('needs-attention');
      expect(getCounts.get('player-lists/l-over')).toBe(1);
      expect(throwingStorage.getItem(metaKey)).toBeNull();
      expect(localPlayerListsFor('alice').read().map((item) => item.id)).toEqual(['l-good-1']);

      // Pass 2: meta persistence still throws; over-cap roster is NOT re-fetched and a new cloud sibling still syncs
      clock.now += 1000;
      const sibling2 = playerListData('l-good-2', 'Valid Sibling 2');
      await store.insert('player-lists', 'alice', {
        id: 'l-good-2',
        name: sibling2.name,
        data: sibling2,
      });
      expect(await runSyncPass(makeDeps())).toBe('needs-attention');
      expect(getCounts.get('player-lists/l-over')).toBe(1);
      expect(localPlayerListsFor('alice').read().map((item) => item.id).sort()).toEqual(['l-good-1', 'l-good-2']);

      // Pass 3: meta persistence still throws; over-cap roster is still NOT re-fetched and a local sibling uploads
      clock.now += 1000;
      const sibling3 = playerListData('l-good-3', 'Local Sibling 3');
      const currentLists = localPlayerListsFor('alice').read().map((item) => item.data);
      throwingStorage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([...currentLists, sibling3]));
      expect(await runSyncPass(makeDeps())).toBe('needs-attention');
      expect(getCounts.get('player-lists/l-over')).toBe(1);
      expect(nameOf((await store.get('player-lists', 'alice', 'l-good-3'))?.data)).toBe('Local Sibling 3');

      // Another user on the same storage does not inherit Alice's in-memory rejected entry for the same id
      const bobValid = playerListData('l-over', 'Bob Valid Roster');
      await store.insert('player-lists', 'bob', { id: 'l-over', name: bobValid.name, data: bobValid });
      const bobDeps: SyncSessionDeps = {
        storage: throwingStorage,
        userId: 'bob',
        api: inProcessApi({ getUserId: async () => 'bob', getStore: () => store }, 'bob'),
        locals: {
          tournaments: emptyTournaments,
          'player-lists': localPlayerListsFor('bob'),
        },
        guestLocals: {
          tournaments: { read: () => [] },
          'player-lists': { read: () => [] },
        },
        baseline: { tournaments: new Set(), 'player-lists': new Set() },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      };
      expect(await runSyncPass(bobDeps)).toBe('synced');
      expect(localPlayerListsFor('bob').read().map((item) => item.id)).toEqual(['l-over']);

      // Once storage accepts writes again, rejected metadata persists normally
      failMetaWrites = false;
      clock.now += 1000;
      expect(await runSyncPass(makeDeps())).toBe('needs-attention');
      expect(getCounts.get('player-lists/l-over')).toBe(1);
      expect(loadSyncMeta(throwingStorage, 'alice').collections['player-lists'].rejected?.['l-over']).toBeDefined();
    } finally {
      console.error = originalConsoleError;
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('legacy localStorage records with over-long names survive without dirty loops, preserve offline edits, honor remote deletes, and migrate cleanly', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    const map = new Map<string, string>();
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = storage;
    globals.window = {
      localStorage: storage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const store = createMemorySyncStore(() => new Date(clock.now));

      // 1. Legacy tracked records already in localStorage before the 200-char cap
      const legacyUntouchedT = tournamentData('t-untouched', 'U'.repeat(MAX_NAME_LENGTH + 50), {
        players: [
          { id: 'p1', name: 'P'.repeat(MAX_NAME_LENGTH + 30), seed: 1 },
          { id: 'p2', name: 'Bob', seed: 2 },
        ],
      });
      const legacyOfflineEditedTBase = tournamentData('t-offline', 'Original Cup');
      const legacyOfflineEditedTLocal = tournamentData('t-offline', 'E'.repeat(MAX_NAME_LENGTH + 40), {
        players: [
          { id: 'p1', name: 'Q'.repeat(MAX_NAME_LENGTH + 40), seed: 1 },
          { id: 'p2', name: 'Bob', seed: 2 },
        ],
      });
      const legacyRemoteDeletedT = tournamentData('t-deleted-remote', 'D'.repeat(MAX_NAME_LENGTH + 30));
      const legacyUntouchedL = {
        ...playerListData('l-untouched', 'L'.repeat(MAX_NAME_LENGTH + 50)),
        players: [{ name: 'R'.repeat(MAX_NAME_LENGTH + 25) }, { name: 'Ann' }],
      };

      const rowUntouchedT = await store.insert('tournaments', 'alice', {
        id: legacyUntouchedT.id,
        name: legacyUntouchedT.name.slice(0, MAX_NAME_LENGTH),
        data: legacyUntouchedT,
      });
      const rowOfflineT = await store.insert('tournaments', 'alice', {
        id: legacyOfflineEditedTBase.id,
        name: legacyOfflineEditedTBase.name,
        data: legacyOfflineEditedTBase,
      });
      const rowUntouchedL = await store.insert('player-lists', 'alice', {
        id: legacyUntouchedL.id,
        name: legacyUntouchedL.name.slice(0, MAX_NAME_LENGTH),
        data: legacyUntouchedL,
      });

      storage.setItem(
        storageKeyFor('tournaments', 'alice'),
        JSON.stringify([legacyUntouchedT, legacyOfflineEditedTLocal, legacyRemoteDeletedT])
      );
      storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([legacyUntouchedL]));

      // Tracked hashes and queued offline edit hash reflect pre-clamp content from older build
      const offlineEditTime = clock.now + 500;
      const meta = emptySyncMeta();
      meta.importChoice = 'declined';
      meta.collections.tournaments.tracked['t-untouched'] = {
        version: rowUntouchedT!.version,
        createdAt: rowUntouchedT!.createdAt,
        hash: hashRecord(legacyUntouchedT),
      };
      meta.collections.tournaments.tracked['t-offline'] = {
        version: rowOfflineT!.version,
        createdAt: rowOfflineT!.createdAt,
        hash: hashRecord(legacyOfflineEditedTBase),
      };
      meta.collections.tournaments.changes['t-offline'] = {
        at: offlineEditTime,
        hash: hashRecord(legacyOfflineEditedTLocal),
      };
      meta.collections.tournaments.tracked['t-deleted-remote'] = {
        version: 1,
        createdAt: new Date(clock.now).toISOString(),
        hash: hashRecord(legacyRemoteDeletedT),
      };
      meta.collections['player-lists'].tracked['l-untouched'] = {
        version: rowUntouchedL!.version,
        createdAt: rowUntouchedL!.createdAt,
        hash: hashRecord(legacyUntouchedL),
      };
      saveSyncMeta(storage, 'alice', meta);

      const baseApi = inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice');
      const calls: { method: string; collection: string; id: string }[] = [];
      const api: SyncApi = {
        list: (c) => baseApi.list(c),
        get: (c, id) => {
          calls.push({ method: 'get', collection: c, id });
          return baseApi.get(c, id);
        },
        put: (c, id, data, base, editedAt) => {
          calls.push({ method: 'put', collection: c, id });
          return baseApi.put(c, id, data, base, editedAt);
        },
        remove: (c, id, base) => {
          calls.push({ method: 'remove', collection: c, id });
          return baseApi.remove(c, id, base);
        },
      };

      const tournamentsLocal: LocalCollection = {
        read: () => readLocalTournaments('alice'),
        apply({ upsert, remove }) {
          const { tournaments: valid, rejected } = tournamentsFromRecords(upsert);
          const removed = new Set(remove);
          const raw = JSON.parse(storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]') as Array<{
            id: string;
          }>;
          const byId = new Map<string, unknown>(raw.filter((e) => !removed.has(e.id)).map((e) => [e.id, e]));
          for (const t of valid) byId.set(t.id, serializeTournament(t));
          storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([...byId.values()]));
          return { rejected, saved: true };
        },
      };

      const makeDeps = (): SyncSessionDeps => ({
        storage,
        userId: 'alice',
        api,
        locals: {
          tournaments: tournamentsLocal,
          'player-lists': localPlayerListsFor('alice'),
        },
        guestLocals: {
          tournaments: { read: () => readLocalTournaments(null) },
          'player-lists': { read: () => readLocalPlayerLists(null) },
        },
        baseline: { tournaments: new Set(), 'player-lists': new Set() },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      });

      // Reading clamps names in memory without marking untouched legacy records dirty
      expect(readLocalTournaments('alice').find((i) => i.id === 't-untouched')?.data).toMatchObject({
        name: 'U'.repeat(MAX_NAME_LENGTH),
      });
      expect(readLocalPlayerLists('alice')[0]?.data).toMatchObject({
        name: 'L'.repeat(MAX_NAME_LENGTH),
      });

      clock.now += 1000;
      expect(await runSyncPass(makeDeps())).toBe('synced');

      // Untouched legacy records triggered zero PUTs and zero GETs; offline edit uploaded clamped; remote delete dropped locally
      expect(calls).toEqual([{ method: 'put', collection: 'tournaments', id: 't-offline' }]);
      expect(readLocalTournaments('alice').map((i) => i.id).sort()).toEqual(['t-offline', 't-untouched']);
      const uploadedOffline = await store.get('tournaments', 'alice', 't-offline');
      expect(uploadedOffline?.version).toBe(2);
      expect(uploadedOffline?.updatedAt).toBe(new Date(offlineEditTime).toISOString());
      expect(uploadedOffline?.name).toBe('E'.repeat(MAX_NAME_LENGTH));
      expect((uploadedOffline?.data as { players: Array<{ name: string }> }).players[0].name).toBe(
        'Q'.repeat(MAX_NAME_LENGTH)
      );

      // Second pass does nothing at all (no dirty marks, no loop)
      calls.length = 0;
      clock.now += 1000;
      expect(await runSyncPass(makeDeps())).toBe('synced');
      expect(calls).toEqual([]);

      // Later local edit to the untouched legacy record syncs the clamped copy once and settles
      clock.now += 1000;
      const editedUntouched = {
        ...legacyUntouchedT,
        name: 'U'.repeat(MAX_NAME_LENGTH),
        status: 'active' as const,
      };
      storage.setItem(
        storageKeyFor('tournaments', 'alice'),
        JSON.stringify([editedUntouched, uploadedOffline!.data])
      );
      recordLocalChange(makeDeps(), 'tournaments');
      expect(await runSyncPass(makeDeps())).toBe('synced');
      expect(calls).toEqual([{ method: 'put', collection: 'tournaments', id: 't-untouched' }]);
      expect((await store.get('tournaments', 'alice', 't-untouched'))?.version).toBe(2);

      calls.length = 0;
      clock.now += 1000;
      expect(await runSyncPass(makeDeps())).toBe('synced');
      expect(calls).toEqual([]);

      // 2. Legacy guest-key migration preserves pre-clamp hashes and exposes clamped names on read
      const guestLegacyT = tournamentData('t-migrate-long', 'G'.repeat(MAX_NAME_LENGTH + 45));
      const guestLegacyL = playerListData('l-migrate-long', 'H'.repeat(MAX_NAME_LENGTH + 45));
      storage.setItem(storageKeyFor('tournaments', null), JSON.stringify([guestLegacyT]));
      storage.setItem(storageKeyFor('player-lists', null), JSON.stringify([guestLegacyL]));

      const bobMeta = emptySyncMeta();
      bobMeta.collections.tournaments.tracked['t-migrate-long'] = {
        version: 1,
        createdAt: new Date(T0).toISOString(),
        hash: hashRecord(tournamentData('t-migrate-long', 'Earlier Name')),
      };
      bobMeta.collections.tournaments.changes['t-migrate-long'] = {
        at: T0 + 250,
        hash: hashRecord(guestLegacyT),
      };
      bobMeta.collections['player-lists'].tracked['l-migrate-long'] = {
        version: 1,
        createdAt: new Date(T0).toISOString(),
        hash: hashRecord(guestLegacyL),
      };
      saveSyncMeta(storage, 'bob', bobMeta);

      expect(migrateLegacyAccountStorage(storage, 'bob')).toEqual({
        tournaments: true,
        playerLists: true,
      });
      const migratedBobT = readLocalTournaments('bob');
      expect(migratedBobT).toHaveLength(1);
      expect(migratedBobT[0].data).toMatchObject({ name: 'G'.repeat(MAX_NAME_LENGTH) });
      expect(migratedBobT[0].legacyHash).toBe(hashRecord(guestLegacyT));
      const migratedBobMeta = loadSyncMeta(storage, 'bob');
      expect(migratedBobMeta.collections.tournaments.changes['t-migrate-long']).toEqual({
        at: T0 + 250,
        hash: hashRecord(guestLegacyT),
      });
      expect(readLocalPlayerLists('bob')[0]?.data).toMatchObject({ name: 'H'.repeat(MAX_NAME_LENGTH) });
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('saving an unrelated list or tournament does not mark untouched legacy over-long records dirty or overwrite newer cloud copies', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    const map = new Map<string, string>();
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = storage;
    globals.window = {
      localStorage: storage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const clock = { now: T0 };
      const store = createMemorySyncStore(() => new Date(clock.now));

      const legacyL1 = {
        ...playerListData('l1', 'L'.repeat(MAX_NAME_LENGTH + 40)),
        players: [{ name: 'Old Player' }],
      };
      const legacyLOfflineBase = playerListData('l-off', 'Offline Base');
      const legacyLOfflineLocal = {
        ...playerListData('l-off', 'O'.repeat(MAX_NAME_LENGTH + 40)),
        players: [{ name: 'Stale Offline Roster' }],
      };
      const legacyT1 = tournamentData('t1', 'T'.repeat(MAX_NAME_LENGTH + 40));

      const rowL1v1 = await store.insert('player-lists', 'alice', {
        id: legacyL1.id,
        name: legacyL1.name.slice(0, MAX_NAME_LENGTH),
        data: legacyL1,
      });
      const rowLOffv1 = await store.insert('player-lists', 'alice', {
        id: legacyLOfflineBase.id,
        name: legacyLOfflineBase.name,
        data: legacyLOfflineBase,
      });
      const rowT1v1 = await store.insert('tournaments', 'alice', {
        id: legacyT1.id,
        name: legacyT1.name.slice(0, MAX_NAME_LENGTH),
        data: legacyT1,
      });

      // Another device edits l1, l-off, and t1 at T0 + 1000
      clock.now = T0 + 1000;
      const remoteL1v2 = {
        ...playerListData('l1', 'Remote Newer Roster'),
        players: [{ name: 'Fresh Cloud Player' }],
      };
      const remoteLOffv2 = {
        ...playerListData('l-off', 'Remote Newer Offline Winner'),
        players: [{ name: 'Cloud Winner Player' }],
      };
      const remoteT1v2 = tournamentData('t1', 'Remote Newer Tournament');
      await store.update(
        'player-lists',
        'alice',
        { id: 'l1', name: remoteL1v2.name, data: remoteL1v2, editedAt: new Date(clock.now) },
        { version: rowL1v1!.version, createdAt: rowL1v1!.createdAt }
      );
      await store.update(
        'player-lists',
        'alice',
        { id: 'l-off', name: remoteLOffv2.name, data: remoteLOffv2, editedAt: new Date(clock.now) },
        { version: rowLOffv1!.version, createdAt: rowLOffv1!.createdAt }
      );
      await store.update(
        'tournaments',
        'alice',
        { id: 't1', name: remoteT1v2.name, data: remoteT1v2, editedAt: new Date(clock.now) },
        { version: rowT1v1!.version, createdAt: rowT1v1!.createdAt }
      );

      // This device still has legacy v1 copies (plus an older T0 + 500 offline edit on l-off)
      storage.setItem(storageKeyFor('player-lists', 'alice'), JSON.stringify([legacyL1, legacyLOfflineLocal]));
      storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([legacyT1]));

      const meta = emptySyncMeta();
      meta.importChoice = 'declined';
      meta.collections['player-lists'].tracked.l1 = {
        version: rowL1v1!.version,
        createdAt: rowL1v1!.createdAt,
        hash: hashRecord(legacyL1),
      };
      meta.collections['player-lists'].tracked['l-off'] = {
        version: rowLOffv1!.version,
        createdAt: rowLOffv1!.createdAt,
        hash: hashRecord(legacyLOfflineBase),
      };
      meta.collections['player-lists'].changes['l-off'] = {
        at: T0 + 500,
        hash: hashRecord(legacyLOfflineLocal),
      };
      meta.collections.tournaments.tracked.t1 = {
        version: rowT1v1!.version,
        createdAt: rowT1v1!.createdAt,
        hash: hashRecord(legacyT1),
      };
      saveSyncMeta(storage, 'alice', meta);

      const tournamentsLocal: LocalCollection = {
        read: () => readLocalTournaments('alice'),
        apply({ upsert, remove }) {
          const { tournaments: valid, rejected } = tournamentsFromRecords(upsert);
          const removed = new Set(remove);
          const raw = JSON.parse(storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]') as Array<{
            id: string;
          }>;
          const byId = new Map<string, unknown>(raw.filter((e) => !removed.has(e.id)).map((e) => [e.id, e]));
          for (const t of valid) byId.set(t.id, serializeTournament(t));
          storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([...byId.values()]));
          return { rejected, saved: true };
        },
      };

      const makeDeps = (): SyncSessionDeps => ({
        storage,
        userId: 'alice',
        api: inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice'),
        locals: {
          tournaments: tournamentsLocal,
          'player-lists': localPlayerListsFor('alice'),
        },
        guestLocals: {
          tournaments: { read: () => readLocalTournaments(null) },
          'player-lists': { read: () => readLocalPlayerLists(null) },
        },
        baseline: { tournaments: new Set(), 'player-lists': new Set() },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      });

      // At T0 + 2000 (later than remote edits), user saves an unrelated list and tournament
      clock.now = T0 + 2000;
      expect(
        savePlayerList(
          {
            id: 'l2',
            name: 'Unrelated New Roster',
            players: [{ name: 'Zed' }],
            createdAt: new Date(clock.now),
            updatedAt: new Date(clock.now),
          },
          'alice'
        )
      ).toBe(true);
      recordLocalChange(makeDeps(), 'player-lists');

      const t2Data = tournamentData('t2', 'Unrelated New Cup');
      saveTournament(
        {
          ...(t2Data as unknown as Parameters<typeof saveTournament>[0]),
          createdAt: new Date(t2Data.createdAt),
          completedAt: null,
        },
        'alice'
      );
      recordLocalChange(makeDeps(), 'tournaments');

      // Untouched legacy records must NOT be stamped with T0 + 2000; l-off must keep T0 + 500
      const afterUnrelatedSave = loadSyncMeta(storage, 'alice');
      expect(afterUnrelatedSave.collections['player-lists'].changes.l1).toBeUndefined();
      expect(afterUnrelatedSave.collections['player-lists'].changes['l-off']?.at).toBe(T0 + 500);
      expect(afterUnrelatedSave.collections.tournaments.changes.t1).toBeUndefined();

      // Next sync pass pulls the newer remote copies instead of overwriting them
      clock.now = T0 + 3000;
      expect(await runSyncPass(makeDeps())).toBe('synced');

      expect((await store.get('player-lists', 'alice', 'l1'))?.name).toBe('Remote Newer Roster');
      expect((await store.get('player-lists', 'alice', 'l-off'))?.name).toBe('Remote Newer Offline Winner');
      expect((await store.get('player-lists', 'alice', 'l2'))?.name).toBe('Unrelated New Roster');
      expect((await store.get('tournaments', 'alice', 't1'))?.name).toBe('Remote Newer Tournament');
      expect((await store.get('tournaments', 'alice', 't2'))?.name).toBe('Unrelated New Cup');

      expect(readLocalPlayerLists('alice').find((i) => i.id === 'l1')?.data).toMatchObject({
        name: 'Remote Newer Roster',
      });
      expect(readLocalPlayerLists('alice').find((i) => i.id === 'l-off')?.data).toMatchObject({
        name: 'Remote Newer Offline Winner',
      });
      expect(readLocalTournaments('alice').find((i) => i.id === 't1')?.data).toMatchObject({
        name: 'Remote Newer Tournament',
      });
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('migrating unchanged legacy over-long records rebinds tracked hashes so remotely deleted records stay deleted', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    const map = new Map<string, string>();
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = storage;
    globals.window = {
      localStorage: storage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const clock = { now: T0 };
      const store = createMemorySyncStore(() => new Date(clock.now));

      const deletedList = {
        ...playerListData('l-del', 'D'.repeat(MAX_NAME_LENGTH + 45)),
        players: [{ name: 'P'.repeat(MAX_NAME_LENGTH + 20) }],
      };
      const deletedTournament = tournamentData('t-del', 'X'.repeat(MAX_NAME_LENGTH + 45));
      const createdAt = new Date(T0).toISOString();

      storage.setItem(storageKeyFor('player-lists', null), JSON.stringify([deletedList]));
      storage.setItem(storageKeyFor('tournaments', null), JSON.stringify([deletedTournament]));

      const meta = emptySyncMeta();
      meta.importChoice = 'declined';
      meta.collections['player-lists'].tracked['l-del'] = {
        version: 3,
        createdAt,
        hash: hashRecord(deletedList),
      };
      meta.collections.tournaments.tracked['t-del'] = {
        version: 2,
        createdAt,
        hash: hashRecord(deletedTournament),
      };
      saveSyncMeta(storage, 'alice', meta);

      expect(migrateLegacyAccountStorage(storage, 'alice')).toEqual({
        tournaments: true,
        playerLists: true,
      });

      const migratedList = readLocalPlayerLists('alice')[0];
      const migratedTournament = readLocalTournaments('alice')[0];
      const migratedMeta = loadSyncMeta(storage, 'alice');
      expect(migratedList.legacyHash).toBe(hashRecord(deletedList));
      expect(migratedTournament.legacyHash).toBe(hashRecord(deletedTournament));
      expect(migratedMeta.collections['player-lists'].tracked['l-del']).toEqual({
        version: 3,
        createdAt,
        hash: hashRecord(deletedList),
      });
      expect(migratedMeta.collections.tournaments.tracked['t-del']).toEqual({
        version: 2,
        createdAt,
        hash: hashRecord(deletedTournament),
      });

      const tournamentsLocal: LocalCollection = {
        read: () => readLocalTournaments('alice'),
        apply({ upsert, remove }) {
          const { tournaments: valid, rejected } = tournamentsFromRecords(upsert);
          const removed = new Set(remove);
          const raw = JSON.parse(storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]') as Array<{
            id: string;
          }>;
          const byId = new Map<string, unknown>(raw.filter((e) => !removed.has(e.id)).map((e) => [e.id, e]));
          for (const t of valid) byId.set(t.id, serializeTournament(t));
          storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([...byId.values()]));
          return { rejected, saved: true };
        },
      };

      const makeDeps = (): SyncSessionDeps => ({
        storage,
        userId: 'alice',
        api: inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice'),
        locals: {
          tournaments: tournamentsLocal,
          'player-lists': localPlayerListsFor('alice'),
        },
        guestLocals: {
          tournaments: { read: () => readLocalTournaments(null) },
          'player-lists': { read: () => readLocalPlayerLists(null) },
        },
        baseline: { tournaments: new Set(), 'player-lists': new Set() },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      });

      // Server has already deleted both records; two sync passes must drop them and never re-upload
      clock.now += 1000;
      expect(await runSyncPass(makeDeps())).toBe('synced');
      expect(readLocalPlayerLists('alice')).toEqual([]);
      expect(readLocalTournaments('alice')).toEqual([]);
      expect(await store.list('player-lists', 'alice')).toEqual([]);
      expect(await store.list('tournaments', 'alice')).toEqual([]);

      clock.now += 1000;
      expect(await runSyncPass(makeDeps())).toBe('synced');
      expect(readLocalPlayerLists('alice')).toEqual([]);
      expect(readLocalTournaments('alice')).toEqual([]);
      expect(await store.list('player-lists', 'alice')).toEqual([]);
      expect(await store.list('tournaments', 'alice')).toEqual([]);
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('saving unrelated guest records before account migration preserves queued over-long account edits without mixing guest edits', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    const map = new Map<string, string>();
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = storage;
    globals.window = {
      localStorage: storage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const clock = { now: T0 };
      const store = createMemorySyncStore(() => new Date(clock.now));

      // Alice synced under an older shared-storage build and queued offline edits with over-long names
      const cloudListV1 = playerListData('alice-l1', 'Cloud Roster v1');
      const aliceEditedList = {
        ...playerListData('alice-l1', 'A'.repeat(MAX_NAME_LENGTH + 45)),
        players: [{ name: 'Alice Edited Player' }],
      };
      const cloudTournamentV1 = tournamentData('alice-t1', 'Cloud Cup v1');
      const aliceEditedTournament = tournamentData('alice-t1', 'B'.repeat(MAX_NAME_LENGTH + 45));

      const rowL1 = await store.insert('player-lists', 'alice', {
        id: cloudListV1.id,
        name: cloudListV1.name,
        data: cloudListV1,
      });
      const rowT1 = await store.insert('tournaments', 'alice', {
        id: cloudTournamentV1.id,
        name: cloudTournamentV1.name,
        data: cloudTournamentV1,
      });

      // Also seed a second Alice record that a guest will actually edit (must NOT be mixed into Alice's account)
      const cloudListV2Base = playerListData('alice-l-guest-edited', 'Alice Cloud Original');
      const aliceEditedList2 = {
        ...playerListData('alice-l-guest-edited', 'C'.repeat(MAX_NAME_LENGTH + 45)),
        players: [{ name: 'Alice Original Edit' }],
      };
      const rowL2 = await store.insert('player-lists', 'alice', {
        id: cloudListV2Base.id,
        name: cloudListV2Base.name,
        data: cloudListV2Base,
      });

      storage.setItem(storageKeyFor('player-lists', null), JSON.stringify([aliceEditedList, aliceEditedList2]));
      storage.setItem(storageKeyFor('tournaments', null), JSON.stringify([aliceEditedTournament]));

      const aliceMeta = emptySyncMeta();
      aliceMeta.importChoice = 'declined';
      aliceMeta.collections['player-lists'].tracked['alice-l1'] = {
        version: rowL1!.version,
        createdAt: rowL1!.createdAt,
        hash: hashRecord(cloudListV1),
      };
      aliceMeta.collections['player-lists'].changes['alice-l1'] = {
        at: T0 + 500,
        hash: hashRecord(aliceEditedList),
      };
      aliceMeta.collections['player-lists'].tracked['alice-l-guest-edited'] = {
        version: rowL2!.version,
        createdAt: rowL2!.createdAt,
        hash: hashRecord(cloudListV2Base),
      };
      aliceMeta.collections['player-lists'].changes['alice-l-guest-edited'] = {
        at: T0 + 500,
        hash: hashRecord(aliceEditedList2),
      };
      aliceMeta.collections.tournaments.tracked['alice-t1'] = {
        version: rowT1!.version,
        createdAt: rowT1!.createdAt,
        hash: hashRecord(cloudTournamentV1),
      };
      aliceMeta.collections.tournaments.changes['alice-t1'] = {
        at: T0 + 500,
        hash: hashRecord(aliceEditedTournament),
      };
      saveSyncMeta(storage, 'alice', aliceMeta);

      // Before Alice signs in, a guest saves an unrelated guest list and tournament, and edits alice-l-guest-edited
      clock.now = T0 + 1500;
      expect(
        savePlayerList(
          {
            id: 'guest-l1',
            name: 'Guest Unrelated List',
            players: [{ name: 'Guest One' }],
            createdAt: new Date(clock.now),
            updatedAt: new Date(clock.now),
          },
          null
        )
      ).toBe(true);
      expect(
        savePlayerList(
          {
            id: 'alice-l-guest-edited',
            name: 'Guest Overwrote This List',
            players: [{ name: 'Guest Intruder' }],
            createdAt: new Date(T0),
            updatedAt: new Date(clock.now),
          },
          null
        )
      ).toBe(true);
      const guestT = tournamentData('guest-t1', 'Guest Unrelated Cup');
      saveTournament(
        {
          ...(guestT as unknown as Parameters<typeof saveTournament>[0]),
          createdAt: new Date(guestT.createdAt),
          completedAt: null,
        },
        null
      );

      // Alice now signs in and migrates legacy shared storage
      clock.now = T0 + 2500;
      expect(migrateLegacyAccountStorage(storage, 'alice')).toEqual({
        tournaments: true,
        playerLists: true,
      });

      const tournamentsLocal: LocalCollection = {
        read: () => readLocalTournaments('alice'),
        apply({ upsert, remove }) {
          const { tournaments: valid, rejected } = tournamentsFromRecords(upsert);
          const removed = new Set(remove);
          const raw = JSON.parse(storage.getItem(storageKeyFor('tournaments', 'alice')) ?? '[]') as Array<{
            id: string;
          }>;
          const byId = new Map<string, unknown>(raw.filter((e) => !removed.has(e.id)).map((e) => [e.id, e]));
          for (const t of valid) byId.set(t.id, serializeTournament(t));
          storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([...byId.values()]));
          return { rejected, saved: true };
        },
      };

      const aliceDeps: SyncSessionDeps = {
        storage,
        userId: 'alice',
        api: inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice'),
        locals: {
          tournaments: tournamentsLocal,
          'player-lists': localPlayerListsFor('alice'),
        },
        guestLocals: {
          tournaments: { read: () => readLocalTournaments(null) },
          'player-lists': { read: () => readLocalPlayerLists(null) },
        },
        baseline: {
          tournaments: new Set(readLocalTournaments(null).map((i) => i.id)),
          'player-lists': new Set(readLocalPlayerLists(null).map((i) => i.id)),
        },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      };

      expect(await runSyncPass(aliceDeps)).toBe('synced');

      // Alice's untouched queued edits survived and uploaded clamped with their original edit timestamp
      const syncedList = await store.get('player-lists', 'alice', 'alice-l1');
      expect(syncedList?.version).toBe(2);
      expect(syncedList?.name).toBe('A'.repeat(MAX_NAME_LENGTH));
      expect(syncedList?.updatedAt).toBe(new Date(T0 + 500).toISOString());

      const syncedTournament = await store.get('tournaments', 'alice', 'alice-t1');
      expect(syncedTournament?.version).toBe(2);
      expect(syncedTournament?.name).toBe('B'.repeat(MAX_NAME_LENGTH));
      expect(syncedTournament?.updatedAt).toBe(new Date(T0 + 500).toISOString());

      // The list edited by the guest was NOT uploaded to Alice's cloud account; Alice restored her cloud copy
      const untouchedCloudList = await store.get('player-lists', 'alice', 'alice-l-guest-edited');
      expect(untouchedCloudList?.version).toBe(1);
      expect(untouchedCloudList?.name).toBe('Alice Cloud Original');
      expect(readLocalPlayerLists('alice').find((i) => i.id === 'alice-l-guest-edited')?.data).toMatchObject({
        name: 'Alice Cloud Original',
      });

      // Guest records stayed in guest storage and were never uploaded to Alice's account
      expect(await store.get('player-lists', 'alice', 'guest-l1')).toBeNull();
      expect(await store.get('tournaments', 'alice', 'guest-t1')).toBeNull();
      expect(readLocalPlayerLists(null).map((i) => i.id).sort()).toEqual(['alice-l-guest-edited', 'guest-l1']);
      expect(readLocalTournaments(null).map((i) => i.id)).toEqual(['guest-t1']);
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('upgraded tab does not rebase shared bookkeeping ahead of storage or break older tabs', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    const map = new Map<string, string>();
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = storage;
    globals.window = {
      localStorage: storage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const clock = { now: T0 };
      const store = createMemorySyncStore(() => new Date(clock.now));

      // 1A: Clean synced legacy record shared between an upgraded tab and an older pre-upgrade tab
      const legacyClean = {
        ...playerListData('l-clean', 'C'.repeat(MAX_NAME_LENGTH + 40)),
        players: [{ name: 'Alice' }],
      };
      const rowClean = await store.insert('player-lists', 'alice', {
        id: legacyClean.id,
        name: legacyClean.name.slice(0, MAX_NAME_LENGTH),
        data: legacyClean,
      });

      // 1B: Queued offline edit from the older tab before the upgraded tab tries to sync offline
      const cloudBase = playerListData('l-off', 'Cloud Base');
      const rowOff = await store.insert('player-lists', 'alice', {
        id: cloudBase.id,
        name: cloudBase.name,
        data: cloudBase,
      });
      const legacyOfflineEdit = {
        ...playerListData('l-off', 'O'.repeat(MAX_NAME_LENGTH + 40)),
        players: [{ name: 'Offline Queued Winner' }],
      };

      const accountListsKey = storageKeyFor('player-lists', 'alice');
      storage.setItem(accountListsKey, JSON.stringify([legacyClean, legacyOfflineEdit]));
      storage.setItem(storageKeyFor('tournaments', 'alice'), JSON.stringify([]));

      const meta = emptySyncMeta();
      meta.importChoice = 'declined';
      meta.collections['player-lists'].tracked['l-clean'] = {
        version: rowClean!.version,
        createdAt: rowClean!.createdAt,
        hash: hashRecord(legacyClean),
      };
      meta.collections['player-lists'].tracked['l-off'] = {
        version: rowOff!.version,
        createdAt: rowOff!.createdAt,
        hash: hashRecord(cloudBase),
      };
      meta.collections['player-lists'].changes['l-off'] = {
        at: T0 + 500,
        hash: hashRecord(legacyOfflineEdit),
      };
      saveSyncMeta(storage, 'alice', meta);

      const baseApi = inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice');
      let getCount = 0;
      const countingApi: SyncApi = {
        list: (c) => baseApi.list(c),
        get: (c, id) => {
          getCount++;
          return baseApi.get(c, id);
        },
        put: (c, id, data, base, editedAt) => baseApi.put(c, id, data, base, editedAt),
        remove: (c, id, base) => baseApi.remove(c, id, base),
      };
      const offlineApi: SyncApi = {
        list: async (c) => (c === 'tournaments' ? { ok: true, value: [] } : { ok: false, status: 0 }),
        get: async () => ({ ok: false, status: 0 }),
        put: async () => ({ ok: false, status: 0 }),
        remove: async () => ({ ok: false, status: 0 }),
      };

      const emptyTournamentsLocal: LocalCollection = {
        read: () => [],
        apply: () => ({ rejected: [], saved: true }),
      };

      // Simulate an older pre-upgrade tab: hashes raw stored entries without clamping or legacyHash
      const olderPlayerListsLocal: LocalCollection = {
        read: () => {
          const raw = JSON.parse(storage.getItem(accountListsKey) ?? '[]') as Array<Record<string, unknown>>;
          return raw.map((entry) => ({ id: String(entry.id), data: entry }));
        },
        apply({ upsert, remove }) {
          const raw = JSON.parse(storage.getItem(accountListsKey) ?? '[]') as Array<Record<string, unknown>>;
          const removed = new Set(remove);
          const byId = new Map<string, unknown>(
            raw.filter((e) => !removed.has(String(e.id))).map((e) => [String(e.id), e])
          );
          for (const rec of upsert) byId.set(rec.id, rec.data);
          storage.setItem(accountListsKey, JSON.stringify([...byId.values()]));
          return { rejected: [], saved: true };
        },
      };

      const makeDeps = (api: SyncApi, listsLocal: LocalCollection): SyncSessionDeps => ({
        storage,
        userId: 'alice',
        api,
        locals: {
          tournaments: emptyTournamentsLocal,
          'player-lists': listsLocal,
        },
        guestLocals: {
          tournaments: { read: () => [] },
          'player-lists': { read: () => [] },
        },
        baseline: { tournaments: new Set(), 'player-lists': new Set() },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      });

      // Upgraded tab tries to sync while offline: must NOT invalidate the older tab's queued offline edit
      clock.now = T0 + 1000;
      expect(await runSyncPass(makeDeps(offlineApi, localPlayerListsFor('alice')))).toBe('offline');

      // Connection returns and the older tab syncs first: must push l-off (not overwrite it with v1)
      // and must NOT spuriously re-download l-clean
      clock.now = T0 + 2000;
      expect(await runSyncPass(makeDeps(countingApi, olderPlayerListsLocal))).toBe('synced');
      expect(getCount).toBe(0);
      const syncedOff = await store.get('player-lists', 'alice', 'l-off');
      expect(syncedOff?.version).toBe(2);
      expect((syncedOff?.data as { players: Array<{ name: string }> }).players[0].name).toBe(
        'Offline Queued Winner'
      );
      expect(syncedOff?.updatedAt).toBe(new Date(T0 + 500).toISOString());

      // Pulling a sibling cloud record during an upgraded pass must also leave l-clean aligned
      const siblingRemote = playerListData('l-sibling', 'Sibling Cloud Roster');
      await store.insert('player-lists', 'alice', {
        id: siblingRemote.id,
        name: siblingRemote.name,
        data: siblingRemote,
      });

      // Alternating passes between upgraded and older tabs must pull only l-sibling (once) and
      // never trigger repeated downloads of l-clean
      clock.now = T0 + 3000;
      expect(await runSyncPass(makeDeps(countingApi, localPlayerListsFor('alice')))).toBe('synced');
      expect(getCount).toBe(1);
      clock.now = T0 + 4000;
      expect(await runSyncPass(makeDeps(countingApi, olderPlayerListsLocal))).toBe('synced');
      clock.now = T0 + 5000;
      expect(await runSyncPass(makeDeps(countingApi, localPlayerListsFor('alice')))).toBe('synced');
      clock.now = T0 + 6000;
      expect(await runSyncPass(makeDeps(countingApi, olderPlayerListsLocal))).toBe('synced');
      expect(getCount).toBe(1);
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });

  test('legacy migration retains pre-clamp queued edits if persisting sync metadata fails', async () => {
    const globals = globalThis as unknown as Record<string, unknown>;
    const savedWindow = Object.getOwnPropertyDescriptor(globals, 'window');
    const savedLocalStorage = Object.getOwnPropertyDescriptor(globals, 'localStorage');

    const map = new Map<string, string>();
    let failMetaWrite = false;
    const storage: Storage = {
      getItem: (key) => map.get(key) ?? null,
      setItem: (key, value) => {
        if (failMetaWrite && key === syncMetaKey('alice')) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        map.set(key, String(value));
      },
      removeItem: (key) => {
        map.delete(key);
      },
      clear: () => {
        map.clear();
      },
      get length() {
        return map.size;
      },
      key: (index) => [...map.keys()][index] ?? null,
    };
    const winTarget = new EventTarget();
    globals.localStorage = storage;
    globals.window = {
      localStorage: storage,
      addEventListener: winTarget.addEventListener.bind(winTarget),
      removeEventListener: winTarget.removeEventListener.bind(winTarget),
      dispatchEvent: winTarget.dispatchEvent.bind(winTarget),
    };

    try {
      const clock = { now: T0 };
      const store = createMemorySyncStore(() => new Date(clock.now));

      const cloudListV1 = playerListData('alice-l1', 'Cloud Roster v1');
      const rowL1 = await store.insert('player-lists', 'alice', {
        id: cloudListV1.id,
        name: cloudListV1.name,
        data: cloudListV1,
      });

      const aliceEditedList = {
        ...playerListData('alice-l1', 'A'.repeat(MAX_NAME_LENGTH + 45)),
        players: [{ name: 'Surviving Offline Edit' }],
      };

      storage.setItem(storageKeyFor('player-lists', null), JSON.stringify([aliceEditedList]));
      storage.setItem(storageKeyFor('tournaments', null), JSON.stringify([]));

      const aliceMeta = emptySyncMeta();
      aliceMeta.importChoice = 'declined';
      aliceMeta.collections['player-lists'].tracked['alice-l1'] = {
        version: rowL1!.version,
        createdAt: rowL1!.createdAt,
        hash: hashRecord(cloudListV1),
      };
      aliceMeta.collections['player-lists'].changes['alice-l1'] = {
        at: T0 + 500,
        hash: hashRecord(aliceEditedList),
      };
      saveSyncMeta(storage, 'alice', aliceMeta);

      // Simulate quota failure when migrateLegacyAccountStorage tries to persist sync metadata
      failMetaWrite = true;
      migrateLegacyAccountStorage(storage, 'alice');
      failMetaWrite = false;

      const aliceDeps: SyncSessionDeps = {
        storage,
        userId: 'alice',
        api: inProcessApi({ getUserId: async () => 'alice', getStore: () => store }, 'alice'),
        locals: {
          tournaments: {
            read: () => readLocalTournaments('alice'),
            apply: () => ({ rejected: [], saved: true }),
          },
          'player-lists': localPlayerListsFor('alice'),
        },
        guestLocals: {
          tournaments: { read: () => readLocalTournaments(null) },
          'player-lists': { read: () => readLocalPlayerLists(null) },
        },
        baseline: { tournaments: new Set(), 'player-lists': new Set() },
        now: () => clock.now,
        isActive: () => true,
        withLock: (pass) => pass(),
      };

      // Next sync pass must upload the queued edit clamped instead of discarding it and pulling v1
      clock.now = T0 + 2000;
      expect(await runSyncPass(aliceDeps)).toBe('synced');
      const synced = await store.get('player-lists', 'alice', 'alice-l1');
      expect(synced?.version).toBe(2);
      expect(synced?.name).toBe('A'.repeat(MAX_NAME_LENGTH));
      expect((synced?.data as { players: Array<{ name: string }> }).players[0].name).toBe(
        'Surviving Offline Edit'
      );
      expect(synced?.updatedAt).toBe(new Date(T0 + 500).toISOString());
    } finally {
      if (savedWindow) Object.defineProperty(globals, 'window', savedWindow);
      else delete globals.window;
      if (savedLocalStorage) Object.defineProperty(globals, 'localStorage', savedLocalStorage);
      else delete globals.localStorage;
    }
  });
});
