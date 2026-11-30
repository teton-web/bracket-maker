import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { deleteRecord, getRecord, listRecords, putRecord, validateSyncData } from '@/lib/sync/handlers';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { MAX_SYNC_BODY_BYTES } from '@/lib/sync/types';
import { sessionUserId } from '@/lib/auth/session-user';
import { depsFor, playerListData, request, tournamentData } from './helpers/sync';

// WCP bm-8: the sync API checks the session first (401), scopes every row to its owner
// (another user's row is a 404), and rejects stale versions with 409

const ALICE = 'user-alice';
const BOB = 'user-bob';
const path = (collection: string, id?: string) => `/api/sync/${collection}${id ? `/${id}` : ''}`;

async function put(deps: ReturnType<typeof depsFor>, collection: string, id: string, data: unknown, baseVersion: number | null) {
  return putRecord(deps, collection, id, request('PUT', path(collection, id), { data, baseVersion }));
}

describe('unauthenticated requests', () => {
  test('get 401 on every method before anything else is checked', async () => {
    const store = createMemorySyncStore();
    await store.insert('tournaments', ALICE, { id: 't1', name: 'T', data: tournamentData('t1') });
    for (const deps of [depsFor(null, store), depsFor(null, null)]) {
      for (const collection of ['tournaments', 'player-lists', 'no-such-collection']) {
        expect((await listRecords(deps, collection)).status).toBe(401);
        expect((await getRecord(deps, collection, 't1')).status).toBe(401);
        expect((await put(deps, collection, 't1', tournamentData('t1'), null)).status).toBe(401);
        expect((await deleteRecord(deps, collection, 't1', request('DELETE', path(collection, 't1')))).status).toBe(401);
      }
    }
    // Nothing was touched
    expect((await store.get('tournaments', ALICE, 't1'))?.version).toBe(1);
  });

  test('401 bodies carry no data', async () => {
    const response = await listRecords(depsFor(null, createMemorySyncStore()), 'tournaments');
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('ownership', () => {
  test("another user's row is a 404 and is never changed", async () => {
    const store = createMemorySyncStore();
    const alice = depsFor(ALICE, store);
    const bob = depsFor(BOB, store);
    expect((await put(alice, 'tournaments', 't1', tournamentData('t1', 'Alice cup'), null)).status).toBe(201);

    expect((await getRecord(bob, 'tournaments', 't1')).status).toBe(404);
    expect(await (await getRecord(bob, 'tournaments', 't1')).json()).toEqual({ error: 'not-found' });
    expect((await deleteRecord(bob, 'tournaments', 't1', request('DELETE', path('tournaments', 't1')))).status).toBe(404);
    expect(
      (await deleteRecord(bob, 'tournaments', 't1', request('DELETE', `${path('tournaments', 't1')}?baseVersion=1`))).status
    ).toBe(404);
    expect(await (await listRecords(bob, 'tournaments')).json()).toEqual({ records: [] });

    // The same id written by Bob is Bob's own row; Alice's row is untouched
    const bobPut = await put(bob, 'tournaments', 't1', tournamentData('t1', 'Bob cup'), 1);
    expect(bobPut.status).toBe(201);
    const aliceRow = await store.get('tournaments', ALICE, 't1');
    expect(aliceRow?.name).toBe('Alice cup');
    expect(aliceRow?.version).toBe(1);
    expect((await store.get('tournaments', BOB, 't1'))?.name).toBe('Bob cup');
  });

  test('a missing row and a foreign row give the same response', async () => {
    const store = createMemorySyncStore();
    await put(depsFor(ALICE, store), 'player-lists', 'l1', playerListData('l1'), null);
    const bob = depsFor(BOB, store);
    const foreign = await getRecord(bob, 'player-lists', 'l1');
    const missing = await getRecord(bob, 'player-lists', 'l2');
    expect(foreign.status).toBe(missing.status);
    expect(await foreign.json()).toEqual(await missing.json());
  });
});

describe('records', () => {
  test('create, read, list, update and delete with versions', async () => {
    const store = createMemorySyncStore();
    const alice = depsFor(ALICE, store);

    const created = await put(alice, 'tournaments', 't1', tournamentData('t1', 'Spring'), null);
    expect(created.status).toBe(201);
    expect((await created.json()).record).toMatchObject({ id: 't1', name: 'Spring', version: 1 });

    const listed = await (await listRecords(alice, 'tournaments')).json();
    expect(listed.records).toHaveLength(1);
    expect(listed.records[0]).toMatchObject({ id: 't1', name: 'Spring', version: 1 });
    expect(listed.records[0].data).toBeUndefined();

    const updated = await put(alice, 'tournaments', 't1', tournamentData('t1', 'Spring finals'), 1);
    expect(updated.status).toBe(200);
    expect((await updated.json()).record).toMatchObject({ name: 'Spring finals', version: 2 });

    const read = await (await getRecord(alice, 'tournaments', 't1')).json();
    expect(read.record.data).toEqual(tournamentData('t1', 'Spring finals'));

    expect((await deleteRecord(alice, 'tournaments', 't1', request('DELETE', `${path('tournaments', 't1')}?baseVersion=2`))).status).toBe(204);
    expect((await getRecord(alice, 'tournaments', 't1')).status).toBe(404);
  });

  test('a stale version gets 409 with the current record', async () => {
    const store = createMemorySyncStore();
    const alice = depsFor(ALICE, store);
    await put(alice, 'tournaments', 't1', tournamentData('t1', 'v1'), null);
    await put(alice, 'tournaments', 't1', tournamentData('t1', 'v2'), 1);

    const stale = await put(alice, 'tournaments', 't1', tournamentData('t1', 'stale'), 1);
    expect(stale.status).toBe(409);
    const body = await stale.json();
    expect(body.error).toBe('version-conflict');
    expect(body.record).toMatchObject({ name: 'v2', version: 2 });

    // Creating an id that exists is also a conflict
    expect((await put(alice, 'tournaments', 't1', tournamentData('t1'), null)).status).toBe(409);

    const staleDelete = await deleteRecord(alice, 'tournaments', 't1', request('DELETE', `${path('tournaments', 't1')}?baseVersion=1`));
    expect(staleDelete.status).toBe(409);
    expect((await staleDelete.json()).record.version).toBe(2);
    expect((await store.get('tournaments', ALICE, 't1'))?.name).toBe('v2');
  });

  test('an update to a row deleted elsewhere re-creates it', async () => {
    const store = createMemorySyncStore();
    const alice = depsFor(ALICE, store);
    await put(alice, 'tournaments', 't1', tournamentData('t1'), null);
    await deleteRecord(alice, 'tournaments', 't1', request('DELETE', path('tournaments', 't1')));
    const recreated = await put(alice, 'tournaments', 't1', tournamentData('t1', 'kept edit'), 1);
    expect(recreated.status).toBe(201);
    expect((await recreated.json()).record).toMatchObject({ name: 'kept edit', version: 1 });
  });

  test('rejects bad input', async () => {
    const store = createMemorySyncStore();
    const alice = depsFor(ALICE, store);
    // Unknown collection, malformed id
    expect((await listRecords(alice, 'users')).status).toBe(404);
    expect((await getRecord(alice, 'tournaments', 'bad id!')).status).toBe(404);
    // Body problems
    const raw = (body: string) =>
      putRecord(alice, 'tournaments', 't1', new Request('http://localhost/api/sync/tournaments/t1', { method: 'PUT', body }));
    expect((await raw('not json')).status).toBe(400);
    expect((await raw('[]')).status).toBe(400);
    expect((await put(alice, 'tournaments', 't1', tournamentData('t1'), 0)).status).toBe(400);
    expect((await put(alice, 'tournaments', 't1', tournamentData('t1'), 1.5)).status).toBe(400);
    expect((await raw(JSON.stringify({ data: tournamentData('t1') }))).status).toBe(400);
    // Data that isn't a valid record, or whose id doesn't match the URL
    expect((await put(alice, 'tournaments', 't1', { id: 't1' }, null)).status).toBe(400);
    expect((await put(alice, 'tournaments', 't1', tournamentData('t2'), null)).status).toBe(400);
    expect((await put(alice, 'player-lists', 't1', tournamentData('t1'), null)).status).toBe(400);
    // Too large
    const big = tournamentData('t1', 'x'.repeat(MAX_SYNC_BODY_BYTES));
    expect((await put(alice, 'tournaments', 't1', big, null)).status).toBe(413);
    expect(store.rows.size).toBe(0);
  });

  test('without a database the API answers 503 to signed-in users', async () => {
    const response = await listRecords(depsFor(ALICE, null), 'tournaments');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'sync-unavailable' });
  });

  test('validateSyncData keeps a bounded name', () => {
    expect(validateSyncData('tournaments', 't1', tournamentData('t1', 'n'.repeat(500)))).toHaveLength(200);
    expect(validateSyncData('player-lists', 'l1', playerListData('l1', 'Friday'))).toBe('Friday');
    expect(validateSyncData('player-lists', 'l1', playerListData('l2'))).toBeNull();
  });
});

describe('session user id', () => {
  test('reads the Neon Auth user id from getSession / useSession payloads', () => {
    expect(sessionUserId({ user: { id: 'u1', email: 'a@example.com' }, session: { userId: 'u1' } })).toBe('u1');
    expect(sessionUserId({ session: { user: { id: 'u2' } } })).toBe('u2');
    expect(sessionUserId({ session: { userId: 'u3' } })).toBe('u3');
    expect(sessionUserId(null)).toBeNull();
    expect(sessionUserId({ user: { id: '' } })).toBeNull();
    expect(sessionUserId({ user: { email: 'a@example.com' } })).toBeNull();
  });
});

describe('route files', () => {
  test('are dynamic and use the session-checked handlers', () => {
    for (const file of ['app/api/sync/[collection]/route.ts', 'app/api/sync/[collection]/[id]/route.ts']) {
      const source = readFileSync(file, 'utf8');
      expect(source).toContain("export const dynamic = 'force-dynamic'");
      expect(source).toContain('serverSyncDeps');
    }
  });
});
