import { describe, expect, test } from 'bun:test';
import {
  emptyCollectionState,
  importCandidates,
  lastWriteWins,
  noteLocalChanges,
  planSync,
  type CollectionSyncState,
} from '@/lib/sync/engine';
import { canonicalJson, hashRecord } from '@/lib/sync/hash';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { emptySyncMeta, idsSyncedByOtherUsers, parseSyncMeta, syncMetaKey, type MetaStorage } from '@/lib/sync/meta';
import { syncCollection, type LocalCollection, type SyncApi } from '@/lib/sync/runner';
import { serializeTournament, tournamentsFromRecords } from '@/lib/sync/local-data';
import type { SyncSummary } from '@/lib/sync/types';
import { depsFor, inProcessApi, tournamentData } from './helpers/sync';

// WCP bm-8: client sync rules. Last write wins by edit time; ties go to the server copy.

const T0 = Date.parse('2026-11-29T10:00:00.000Z');

function summary(id: string, version: number, updatedAt = T0): SyncSummary {
  const iso = new Date(updatedAt).toISOString();
  return { id, name: id, version, updatedAt: iso, createdAt: iso };
}

function tracked(entries: Record<string, { version: number; data: unknown }>, extra: Partial<CollectionSyncState> = {}) {
  const state = emptyCollectionState();
  for (const [id, { version, data }] of Object.entries(entries)) state.tracked[id] = { version, hash: hashRecord(data) };
  return { ...state, ...extra };
}

describe('hashRecord', () => {
  test('ignores key order and undefined fields, but not values', () => {
    expect(canonicalJson({ b: 1, a: [1, { d: 2, c: undefined }] })).toBe('{"a":[1,{"d":2}],"b":1}');
    expect(hashRecord({ a: 1, b: 2 })).toBe(hashRecord({ b: 2, a: 1 }));
    expect(hashRecord({ a: 1 })).not.toBe(hashRecord({ a: 2 }));
    expect(hashRecord(tournamentData('t1'))).toBe(hashRecord(JSON.parse(JSON.stringify(tournamentData('t1')))));
  });
});

describe('lastWriteWins', () => {
  test('the later edit wins and ties go to the server copy', () => {
    const remote = new Date(T0).toISOString();
    expect(lastWriteWins(T0 + 1, remote)).toBe('local');
    expect(lastWriteWins(T0 - 1, remote)).toBe('remote');
    expect(lastWriteWins(T0, remote)).toBe('remote');
    expect(lastWriteWins(undefined, remote)).toBe('remote');
    expect(lastWriteWins(T0, 'not a date')).toBe('local');
  });
});

describe('noteLocalChanges', () => {
  test('records the first time a synced record changed and clears it when back in step', () => {
    const a = tournamentData('a');
    const b = tournamentData('b');
    let state = tracked({ a: { version: 1, data: a }, b: { version: 1, data: b } });

    state = noteLocalChanges(state, [{ id: 'a', data: { ...a, name: 'edited' } }, { id: 'b', data: b }], T0);
    expect(state.changedAt).toEqual({ a: T0 });
    // Still changed later: keeps the first time. Deleted: noted too.
    state = noteLocalChanges(state, [{ id: 'a', data: { ...a, name: 'edited again' } }], T0 + 5);
    expect(state.changedAt).toEqual({ a: T0, b: T0 + 5 });
    // Back to the synced content
    state = noteLocalChanges(state, [{ id: 'a', data: a }, { id: 'b', data: b }], T0 + 9);
    expect(state.changedAt).toEqual({});
  });
});

describe('planSync', () => {
  const data = tournamentData('t');
  const edited = { ...data, name: 'edited' };
  const always = () => true;

  test('no changes on either side: nothing to do', () => {
    expect(planSync({ local: [{ id: 't', data }], state: tracked({ t: { version: 2, data } }), remote: [summary('t', 2)], shouldUpload: always })).toEqual([]);
  });

  test('local edit or delete with the server unchanged: send it', () => {
    const state = tracked({ t: { version: 2, data } });
    expect(planSync({ local: [{ id: 't', data: edited }], state, remote: [summary('t', 2)], shouldUpload: always })).toEqual([
      { kind: 'push', id: 't', baseVersion: 2 },
    ]);
    expect(planSync({ local: [], state, remote: [summary('t', 2)], shouldUpload: always })).toEqual([
      { kind: 'delete-remote', id: 't', baseVersion: 2 },
    ]);
  });

  test('server moved on and nothing changed here: take the server copy', () => {
    expect(planSync({ local: [{ id: 't', data }], state: tracked({ t: { version: 1, data } }), remote: [summary('t', 3)], shouldUpload: always })).toEqual([
      { kind: 'pull', id: 't' },
    ]);
  });

  test('both changed: last write wins by edit time', () => {
    const newerHere = tracked({ t: { version: 1, data } }, { changedAt: { t: T0 + 10 } });
    const olderHere = tracked({ t: { version: 1, data } }, { changedAt: { t: T0 - 10 } });
    const remote = [summary('t', 2, T0)];
    expect(planSync({ local: [{ id: 't', data: edited }], state: newerHere, remote, shouldUpload: always })).toEqual([
      { kind: 'push', id: 't', baseVersion: 2 },
    ]);
    expect(planSync({ local: [{ id: 't', data: edited }], state: olderHere, remote, shouldUpload: always })).toEqual([
      { kind: 'pull', id: 't' },
    ]);
    // A newer local delete beats an older remote edit, and loses to a newer one
    expect(planSync({ local: [], state: newerHere, remote, shouldUpload: always })).toEqual([
      { kind: 'delete-remote', id: 't', baseVersion: 2 },
    ]);
    expect(planSync({ local: [], state: olderHere, remote, shouldUpload: always })).toEqual([{ kind: 'pull', id: 't' }]);
  });

  test('deleted on the server: drop an unchanged copy, keep an edited one', () => {
    const state = tracked({ t: { version: 1, data } });
    expect(planSync({ local: [{ id: 't', data }], state, remote: [], shouldUpload: always })).toEqual([{ kind: 'delete-local', id: 't' }]);
    expect(planSync({ local: [{ id: 't', data: edited }], state, remote: [], shouldUpload: always })).toEqual([
      { kind: 'push', id: 't', baseVersion: null },
    ]);
    expect(planSync({ local: [], state, remote: [], shouldUpload: always })).toEqual([{ kind: 'forget', id: 't' }]);
  });

  test('untracked records: download new server ones, upload only what shouldUpload allows', () => {
    const state = { ...emptyCollectionState(), localOnly: ['kept'] };
    const local = [
      { id: 'new', data: tournamentData('new') },
      { id: 'guest', data: tournamentData('guest') },
      { id: 'kept', data: tournamentData('kept') },
    ];
    const actions = planSync({
      local,
      state,
      remote: [summary('server', 1), summary('kept', 1)],
      shouldUpload: (id) => id === 'new' || id === 'kept',
    });
    expect(actions).toEqual([
      { kind: 'pull', id: 'server' },
      { kind: 'push', id: 'new', baseVersion: null },
    ]);
  });
});

describe('importCandidates', () => {
  test('untracked local records not kept local and not synced by another account', () => {
    const state = { ...tracked({ synced: { version: 1, data: {} } }), localOnly: ['kept'] };
    const local = ['synced', 'kept', 'theirs', 'mine'].map((id) => ({ id, data: {} }));
    expect(importCandidates(local, state, new Set(['theirs']))).toEqual(['mine']);
  });
});

describe('sync meta', () => {
  function memoryStorage(entries: Record<string, string>): MetaStorage {
    const keys = Object.keys(entries);
    return {
      getItem: (key) => entries[key] ?? null,
      setItem: (key, value) => {
        entries[key] = value;
      },
      get length() {
        return keys.length;
      },
      key: (index) => keys[index] ?? null,
    };
  }

  test('parses defensively and round-trips', () => {
    expect(parseSyncMeta(null)).toEqual(emptySyncMeta());
    expect(parseSyncMeta('not json')).toEqual(emptySyncMeta());
    expect(parseSyncMeta('{"importChoice":"maybe","collections":{"tournaments":{"tracked":{"a":{"version":"1"}}}}}')).toEqual(
      emptySyncMeta()
    );
    const meta = emptySyncMeta();
    meta.importChoice = 'declined';
    meta.collections.tournaments.tracked.a = { version: 3, hash: 'h' };
    meta.collections['player-lists'].localOnly = ['l'];
    meta.collections.tournaments.changedAt.a = T0;
    expect(parseSyncMeta(JSON.stringify(meta))).toEqual(meta);
  });

  test("lists ids other accounts on this browser have synced, not this user's", () => {
    const mine = emptySyncMeta();
    mine.collections.tournaments.tracked.m = { version: 1, hash: 'h' };
    const theirs = emptySyncMeta();
    theirs.collections.tournaments.tracked.x = { version: 1, hash: 'h' };
    theirs.collections['player-lists'].tracked.y = { version: 1, hash: 'h' };
    const storage = memoryStorage({
      [syncMetaKey('me')]: JSON.stringify(mine),
      [syncMetaKey('them')]: JSON.stringify(theirs),
      'bracket-maker-tournaments': '[]',
    });
    expect([...idsSyncedByOtherUsers(storage, 'me', 'tournaments')]).toEqual(['x']);
    expect([...idsSyncedByOtherUsers(storage, 'me', 'player-lists')]).toEqual(['y']);
    expect([...idsSyncedByOtherUsers(storage, 'them', 'tournaments')]).toEqual(['m']);
  });
});

/**
 * A browser: tournaments in memory (validated like localStorage reads), its sync state,
 * and the real client talking to the real handlers in-process as `user`.
 */
function device(user: string, store: ReturnType<typeof createMemorySyncStore>, clock: { now: number }) {
  const items = new Map<string, unknown>();
  const local: LocalCollection & { items: Map<string, unknown> } = {
    items,
    read: () => [...items].map(([id, data]) => ({ id, data })),
    apply({ upsert, remove }) {
      const { tournaments, rejected } = tournamentsFromRecords(upsert);
      for (const t of tournaments) items.set(t.id, serializeTournament(t));
      for (const id of remove) items.delete(id);
      return { rejected };
    },
  };
  let online = true;
  let state = emptyCollectionState();
  const api: SyncApi = inProcessApi(depsFor(user, store), { online: () => online });
  return {
    local,
    get state() {
      return state;
    },
    setOnline(value: boolean) {
      online = value;
    },
    /** A user edit, noted the way the provider does on a local change */
    write(id: string, data: unknown | undefined) {
      if (data === undefined) items.delete(id);
      else items.set(id, data);
      state = noteLocalChanges(state, local.read(), clock.now);
    },
    name(id: string) {
      return (items.get(id) as { name?: string } | undefined)?.name;
    },
    async sync(shouldUpload: (id: string) => boolean = () => true) {
      const result = await syncCollection({ collection: 'tournaments', api, local, state, now: () => clock.now, shouldUpload });
      state = result.state;
      return result.outcome;
    },
  };
}

function setup() {
  const clock = { now: T0 };
  const store = createMemorySyncStore(() => new Date(clock.now));
  return { clock, store, laptop: device('alice', store, clock), phone: device('alice', store, clock) };
}

describe('two devices through the sync API', () => {
  test('a tournament created on one device appears on the other, and edits flow both ways', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'Friday cup'));
    expect(await laptop.sync()).toBe('synced');
    expect(laptop.state.tracked.t1.version).toBe(1);

    clock.now += 1000;
    expect(await phone.sync()).toBe('synced');
    expect(phone.name('t1')).toBe('Friday cup');

    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'Friday finals'));
    await phone.sync();
    clock.now += 1000;
    await laptop.sync();
    expect(laptop.name('t1')).toBe('Friday finals');
    expect((await store.get('tournaments', 'alice', 't1'))?.version).toBe(2);
    // Steady state: another pass changes nothing
    await laptop.sync();
    await phone.sync();
    expect((await store.get('tournaments', 'alice', 't1'))?.version).toBe(2);
  });

  test('concurrent edits: the later edit wins even when it syncs second', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit (older)'));
    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone edit (newer)'));
    clock.now += 1000;
    await laptop.sync(); // older edit reaches the server first
    clock.now += 1000;
    await phone.sync(); // newer edit sees the server moved on, wins by edit time
    await laptop.sync();
    expect(phone.name('t1')).toBe('phone edit (newer)');
    expect(laptop.name('t1')).toBe('phone edit (newer)');
  });

  test('concurrent edits: an older edit that syncs second takes the server copy', async () => {
    const { clock, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone edit (older)'));
    clock.now += 1000;
    laptop.write('t1', tournamentData('t1', 'laptop edit (newer)'));
    await laptop.sync();
    clock.now += 1000;
    await phone.sync();
    expect(phone.name('t1')).toBe('laptop edit (newer)');
    expect(phone.state.changedAt).toEqual({});
  });

  test('a stale write gets 409 and is settled by last write wins', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1', 'original'));
    await laptop.sync();
    await phone.sync();

    // The phone's list says version 1, but the server moves to 2 before its upload lands
    clock.now += 1000;
    phone.write('t1', tournamentData('t1', 'phone (newer)'));
    const racingApi: SyncApi = inProcessApi(depsFor('alice', store));
    const realList = racingApi.list;
    let raced = false;
    racingApi.list = async (collection) => {
      const listed = await realList(collection);
      if (!raced) {
        raced = true;
        await store.update('tournaments', 'alice', { id: 't1', name: 'server', data: tournamentData('t1', 'server (older)'), editedAt: new Date(T0 + 500) }, 1);
      }
      return listed;
    };
    const result = await syncCollection({
      collection: 'tournaments',
      api: racingApi,
      local: phone.local,
      state: phone.state,
      now: () => clock.now,
      shouldUpload: () => true,
    });
    expect(result.outcome).toBe('synced');
    const row = await store.get('tournaments', 'alice', 't1');
    expect((row?.data as { name: string }).name).toBe('phone (newer)');
    expect(row?.version).toBe(3);
  });

  test('deletes propagate; an edit made offline to a record deleted elsewhere comes back', async () => {
    const { clock, store, laptop, phone } = setup();
    laptop.write('t1', tournamentData('t1'));
    laptop.write('t2', tournamentData('t2'));
    await laptop.sync();
    await phone.sync();

    clock.now += 1000;
    laptop.write('t1', undefined);
    laptop.write('t2', undefined);
    await laptop.sync();
    expect(await store.get('tournaments', 'alice', 't1')).toBeNull();

    clock.now += 1000;
    phone.write('t2', tournamentData('t2', 'edited after the delete'));
    await phone.sync();
    expect(phone.local.items.has('t1')).toBe(false);
    expect(phone.name('t2')).toBe('edited after the delete');
    await laptop.sync();
    expect(laptop.name('t2')).toBe('edited after the delete');
  });

  test('records this app cannot read are left alone', async () => {
    const { store, phone } = setup();
    await store.insert('tournaments', 'alice', { id: 'future', name: 'x', data: { id: 'future', format: 'from-the-future' } });
    phone.write('future', tournamentData('future', 'local copy'));
    expect(await phone.sync(() => false)).toBe('synced');
    expect(phone.name('future')).toBe('local copy');
    expect(phone.state.tracked.future).toBeUndefined();
  });

  test('offline, signed out and unconfigured passes keep local data and report why', async () => {
    const { laptop, store } = setup();
    laptop.write('t1', tournamentData('t1'));
    laptop.setOnline(false);
    expect(await laptop.sync()).toBe('offline');
    expect(laptop.local.items.has('t1')).toBe(true);

    const local = laptop.local;
    const run = (api: SyncApi) =>
      syncCollection({ collection: 'tournaments', api, local, state: emptyCollectionState(), now: () => T0, shouldUpload: () => true });
    expect((await run(inProcessApi(depsFor(null, store)))).outcome).toBe('unauthorized');
    expect((await run(inProcessApi(depsFor('alice', null)))).outcome).toBe('unavailable');
    expect(store.rows.size).toBe(0);

    laptop.setOnline(true);
    expect(await laptop.sync()).toBe('synced');
    expect(store.rows.size).toBe(1);
  });

  test("another account never sees or overwrites this account's rows", async () => {
    const { clock, store, laptop } = setup();
    const bobDevice = device('bob', store, clock);
    laptop.write('shared-id', tournamentData('shared-id', 'Alice copy'));
    bobDevice.write('shared-id', tournamentData('shared-id', 'Bob copy'));
    await laptop.sync();
    await bobDevice.sync();
    expect((await store.get('tournaments', 'alice', 'shared-id'))?.name).toBe('Alice copy');
    expect((await store.get('tournaments', 'bob', 'shared-id'))?.name).toBe('Bob copy');
    await laptop.sync();
    expect(laptop.name('shared-id')).toBe('Alice copy');
  });

  test('server stores the edit time, capped at its own clock', async () => {
    const { clock, store, laptop } = setup();
    laptop.write('t1', tournamentData('t1'));
    await laptop.sync();
    clock.now += 60_000;
    const editedAt = clock.now;
    laptop.write('t1', tournamentData('t1', 'edited offline'));
    clock.now += 60_000;
    await laptop.sync();
    expect((await store.get('tournaments', 'alice', 't1'))?.updatedAt).toBe(new Date(editedAt).toISOString());

    const api = inProcessApi(depsFor('alice', store));
    const future = await api.put('tournaments', 't9', tournamentData('t9'), null, clock.now + 86_400_000);
    expect(future.ok && future.value.updatedAt).toBe(new Date(clock.now).toISOString());
  });
});
