import { describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { v4 as uuidv4 } from 'uuid';
import {
  generateBracket,
  generateKnockoutFromGroups,
  generateKnockoutFromSwiss,
  generateSwissNextRound,
} from '@/lib/bracket';
import { serializeTournament } from '@/lib/sync/local-data';
import {
  deleteRecord,
  getRecord,
  listRecords,
  normalizeSyncData,
  parseRevision,
  putRecord,
  validateSyncData,
} from '@/lib/sync/handlers';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import type { SyncStore } from '@/lib/sync/store';
import { MAX_SYNC_BODY_BYTES, MAX_SYNC_NAME_LENGTH, SYNC_USER_HEADER } from '@/lib/sync/types';
import type { Revision } from '@/lib/sync/engine';
import { sessionUserId } from '@/lib/auth/session-user';
import {
  MAX_NAME_LENGTH,
  MAX_PLAYER_LIST_PLAYERS,
  MAX_ROUND_ROBIN_PLAYERS,
  MAX_SWISS_CONFIGURED_ROUNDS,
  MAX_TOURNAMENT_MATCHES,
  MAX_TOURNAMENT_PLAYERS,
  MAX_TOURNAMENT_TOTAL_ITEMS,
  MatchSchema,
  PlayerListEntrySchema,
  PlayerSchema,
  getMaxPlayersForFormat,
} from '@/lib/validators';
import type { Match, Player, Tournament, TournamentFormat, TournamentFormatConfig } from '@/types/tournament';
import { depsFor, playerListData, request, tournamentData } from './helpers/sync';

// WCP bm-8: the sync API checks the session first (401), only accepts requests named for
// the signed-in user (403), scopes every row to its owner (another user's row is a 404),
// and rejects writes against a stale revision with 409

const ALICE = 'user-alice';
const BOB = 'user-bob';
const path = (collection: string, id?: string) => `/api/sync/${collection}${id ? `/${id}` : ''}`;

type Deps = ReturnType<typeof depsFor>;

/** Requests as the client signed in as `as` sends them */
const client = (deps: Deps, as: string | null) => ({
  list: (collection: string) => listRecords(deps, collection, request('GET', path(collection), undefined, as)),
  get: (collection: string, id: string) => getRecord(deps, collection, id, request('GET', path(collection, id), undefined, as)),
  put: (collection: string, id: string, data: unknown, base: Revision | null, extra: Record<string, unknown> = {}) =>
    putRecord(deps, collection, id, request('PUT', path(collection, id), { data, base, ...extra }, as)),
  remove: (collection: string, id: string, base?: Revision) =>
    deleteRecord(
      deps,
      collection,
      id,
      request('DELETE', `${path(collection, id)}${base ? `?version=${base.version}&createdAt=${base.createdAt}` : ''}`, undefined, as)
    ),
});

async function revisionOf(response: Response): Promise<Revision> {
  const { record } = await response.clone().json();
  return { version: record.version, createdAt: record.createdAt };
}

describe('unauthenticated requests', () => {
  test('get 401 on every method before anything else is checked', async () => {
    const store = createMemorySyncStore();
    await store.insert('tournaments', ALICE, { id: 't1', name: 'T', data: tournamentData('t1') });
    for (const deps of [depsFor(null, store), depsFor(null, null)]) {
      for (const as of [null, ALICE]) {
        const api = client(deps, as);
        for (const collection of ['tournaments', 'player-lists', 'no-such-collection']) {
          expect((await api.list(collection)).status).toBe(401);
          expect((await api.get(collection, 't1')).status).toBe(401);
          expect((await api.put(collection, 't1', tournamentData('t1'), null)).status).toBe(401);
          expect((await api.remove(collection, 't1')).status).toBe(401);
        }
      }
    }
    // Nothing was touched
    expect((await store.get('tournaments', ALICE, 't1'))?.version).toBe(1);
  });

  test('401 bodies carry no data', async () => {
    const response = await client(depsFor(null, createMemorySyncStore()), null).list('tournaments');
    expect(await response.json()).toEqual({ error: 'unauthorized' });
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('requests planned for another account', () => {
  test('are refused (403) when X-Sync-User is missing or names someone else', async () => {
    const store = createMemorySyncStore();
    const deps = depsFor(BOB, store); // Bob is signed in now
    for (const as of [null, ALICE]) {
      const api = client(deps, as); // work Alice's session started, or a client that names no one
      expect((await api.list('tournaments')).status).toBe(403);
      expect((await api.get('tournaments', 't1')).status).toBe(403);
      expect((await api.put('tournaments', 't1', tournamentData('t1'), null)).status).toBe(403);
      expect((await api.remove('tournaments', 't1')).status).toBe(403);
    }
    expect(store.rows.size).toBe(0);
    expect(SYNC_USER_HEADER).toBe('x-sync-user');
  });
});

describe('ownership', () => {
  test("another user's row is a 404 and is never changed", async () => {
    const store = createMemorySyncStore();
    const alice = client(depsFor(ALICE, store), ALICE);
    const bob = client(depsFor(BOB, store), BOB);
    const created = await alice.put('tournaments', 't1', tournamentData('t1', 'Alice cup'), null);
    expect(created.status).toBe(201);
    const aliceRevision = await revisionOf(created);

    expect((await bob.get('tournaments', 't1')).status).toBe(404);
    expect(await (await bob.get('tournaments', 't1')).json()).toEqual({ error: 'not-found' });
    expect((await bob.remove('tournaments', 't1')).status).toBe(404);
    expect((await bob.remove('tournaments', 't1', aliceRevision)).status).toBe(404);
    expect(await (await bob.list('tournaments')).json()).toEqual({ records: [] });

    // The same id written by Bob is Bob's own row; Alice's row is untouched
    const bobPut = await bob.put('tournaments', 't1', tournamentData('t1', 'Bob cup'), aliceRevision);
    expect(bobPut.status).toBe(201);
    const aliceRow = await store.get('tournaments', ALICE, 't1');
    expect(aliceRow?.name).toBe('Alice cup');
    expect(aliceRow?.version).toBe(1);
    expect((await store.get('tournaments', BOB, 't1'))?.name).toBe('Bob cup');
  });

  test('a missing row and a foreign row give the same response', async () => {
    const store = createMemorySyncStore();
    await client(depsFor(ALICE, store), ALICE).put('player-lists', 'l1', playerListData('l1'), null);
    const bob = client(depsFor(BOB, store), BOB);
    const foreign = await bob.get('player-lists', 'l1');
    const missing = await bob.get('player-lists', 'l2');
    expect(foreign.status).toBe(missing.status);
    expect(await foreign.json()).toEqual(await missing.json());
  });
});

describe('records', () => {
  test('create, read, list, update and delete with revisions', async () => {
    const store = createMemorySyncStore();
    const alice = client(depsFor(ALICE, store), ALICE);

    const created = await alice.put('tournaments', 't1', tournamentData('t1', 'Spring'), null);
    expect(created.status).toBe(201);
    expect((await created.clone().json()).record).toMatchObject({ id: 't1', name: 'Spring', version: 1 });
    const v1 = await revisionOf(created);

    const listed = await (await alice.list('tournaments')).json();
    expect(listed.records).toHaveLength(1);
    expect(listed.records[0]).toMatchObject({ id: 't1', name: 'Spring', version: 1, createdAt: v1.createdAt });
    expect(listed.records[0].data).toBeUndefined();

    const updated = await alice.put('tournaments', 't1', tournamentData('t1', 'Spring finals'), v1);
    expect(updated.status).toBe(200);
    expect((await updated.clone().json()).record).toMatchObject({ name: 'Spring finals', version: 2 });
    const v2 = await revisionOf(updated);
    expect(v2.createdAt).toBe(v1.createdAt);

    const read = await (await alice.get('tournaments', 't1')).json();
    expect(read.record.data).toEqual(tournamentData('t1', 'Spring finals'));

    expect((await alice.remove('tournaments', 't1', v2)).status).toBe(204);
    expect((await alice.get('tournaments', 't1')).status).toBe(404);
  });

  test('a stale revision gets 409 with the current record', async () => {
    const store = createMemorySyncStore();
    const alice = client(depsFor(ALICE, store), ALICE);
    const v1 = await revisionOf(await alice.put('tournaments', 't1', tournamentData('t1', 'v1'), null));
    await alice.put('tournaments', 't1', tournamentData('t1', 'v2'), v1);

    const stale = await alice.put('tournaments', 't1', tournamentData('t1', 'stale'), v1);
    expect(stale.status).toBe(409);
    const body = await stale.json();
    expect(body.error).toBe('version-conflict');
    expect(body.record).toMatchObject({ name: 'v2', version: 2 });

    // Creating an id that exists is also a conflict
    expect((await alice.put('tournaments', 't1', tournamentData('t1'), null)).status).toBe(409);

    const staleDelete = await alice.remove('tournaments', 't1', v1);
    expect(staleDelete.status).toBe(409);
    expect((await staleDelete.json()).record.version).toBe(2);
    expect((await store.get('tournaments', ALICE, 't1'))?.name).toBe('v2');
  });

  test('a re-created row is a different revision even at version 1', async () => {
    let clock = Date.parse('2026-11-29T10:00:00.000Z');
    const store = createMemorySyncStore(() => new Date(clock));
    const alice = client(depsFor(ALICE, store), ALICE);
    const original = await revisionOf(await alice.put('tournaments', 't1', tournamentData('t1', 'original'), null));
    await alice.remove('tournaments', 't1', original);
    clock += 1000;
    const recreated = await revisionOf(await alice.put('tournaments', 't1', tournamentData('t1', 'replacement'), null));
    expect(recreated.version).toBe(original.version);
    expect(recreated.createdAt).not.toBe(original.createdAt);

    // A writer still holding the original revision can't overwrite or delete the replacement
    const put = await alice.put('tournaments', 't1', tournamentData('t1', 'stale writer'), original);
    expect(put.status).toBe(409);
    expect((await put.json()).record.createdAt).toBe(recreated.createdAt);
    expect((await alice.remove('tournaments', 't1', original)).status).toBe(409);
    expect((await store.get('tournaments', ALICE, 't1'))?.name).toBe('replacement');
  });

  test('an update to a row deleted elsewhere re-creates it', async () => {
    const store = createMemorySyncStore();
    const alice = client(depsFor(ALICE, store), ALICE);
    const v1 = await revisionOf(await alice.put('tournaments', 't1', tournamentData('t1'), null));
    await alice.remove('tournaments', 't1');
    const recreated = await alice.put('tournaments', 't1', tournamentData('t1', 'kept edit'), v1);
    expect(recreated.status).toBe(201);
    expect((await recreated.json()).record).toMatchObject({ name: 'kept edit', version: 1 });
  });

  test('rejects bad input', async () => {
    const store = createMemorySyncStore();
    const deps = depsFor(ALICE, store);
    const alice = client(deps, ALICE);
    // Unknown collection, malformed id
    expect((await alice.list('users')).status).toBe(404);
    expect((await alice.get('tournaments', 'bad id!')).status).toBe(404);
    // Body problems
    const raw = (body: string) =>
      putRecord(
        deps,
        'tournaments',
        't1',
        new Request('http://localhost/api/sync/tournaments/t1', { method: 'PUT', body, headers: { [SYNC_USER_HEADER]: ALICE } })
      );
    expect((await raw('not json')).status).toBe(400);
    expect((await raw('[]')).status).toBe(400);
    expect((await raw(JSON.stringify({ data: tournamentData('t1') }))).status).toBe(400);
    expect((await alice.put('tournaments', 't1', tournamentData('t1'), { version: 0, createdAt: '2026-01-01T00:00:00Z' })).status).toBe(400);
    expect((await alice.put('tournaments', 't1', tournamentData('t1'), { version: 1.5, createdAt: '2026-01-01T00:00:00Z' })).status).toBe(400);
    expect((await alice.put('tournaments', 't1', tournamentData('t1'), { version: 1, createdAt: 'yesterday' })).status).toBe(400);
    expect((await alice.put('tournaments', 't1', tournamentData('t1'), null, { editedAt: 'soon' })).status).toBe(400);
    expect((await deleteRecord(deps, 'tournaments', 't1', request('DELETE', `${path('tournaments', 't1')}?version=1`, undefined, ALICE))).status).toBe(400);
    // Data that isn't a valid record, or whose id doesn't match the URL
    expect((await alice.put('tournaments', 't1', { id: 't1' }, null)).status).toBe(400);
    expect((await alice.put('tournaments', 't1', tournamentData('t2'), null)).status).toBe(400);
    expect((await alice.put('player-lists', 't1', tournamentData('t1'), null)).status).toBe(400);
    // Out-of-range match round rejected on sync
    const outOfRange = tournamentData('t1', 'Bounded', {
      format: 'single-elimination',
      matches: [
        {
          id: 'w-out-of-range',
          bracket: 'winners',
          round: 5,
          position: 1,
          player1Id: 't1-p1',
          player2Id: 't1-p2',
          player1Score: null,
          player2Score: null,
          winnerId: null,
          isBye: false,
          nextMatchId: null,
          nextMatchPosition: null,
          loserNextMatchId: null,
          loserNextMatchPosition: null,
        },
      ],
    });
    expect((await alice.put('tournaments', 't1', outOfRange, null)).status).toBe(400);
    // Too large
    const big = tournamentData('t1', 'x'.repeat(MAX_SYNC_BODY_BYTES));
    expect((await alice.put('tournaments', 't1', big, null)).status).toBe(413);
    expect(store.rows.size).toBe(0);
  });

  test('without a database the API answers 503 to signed-in users', async () => {
    const response = await client(depsFor(ALICE, null), ALICE).list('tournaments');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'sync-unavailable' });
  });

  test('validateSyncData keeps a bounded name; parseRevision normalises createdAt', () => {
    expect(MAX_SYNC_NAME_LENGTH).toBe(MAX_NAME_LENGTH);
    expect(validateSyncData('tournaments', 't1', tournamentData('t1', 'n'.repeat(500)))).toHaveLength(MAX_SYNC_NAME_LENGTH);
    expect(validateSyncData('tournaments', 't1', tournamentData('t1', `${'n'.repeat(MAX_SYNC_NAME_LENGTH - 1)}😀end`))).toBe(
      'n'.repeat(MAX_SYNC_NAME_LENGTH - 1)
    );
    expect(validateSyncData('player-lists', 'l1', playerListData('l1', 'Friday'))).toBe('Friday');
    expect(validateSyncData('player-lists', 'l1', playerListData('l2'))).toBeNull();
    expect(parseRevision('3', '2026-11-29T10:00:00Z')).toEqual({ version: 3, createdAt: '2026-11-29T10:00:00.000Z' });
    expect(parseRevision(null, '2026-11-29T10:00:00Z')).toBeNull();
  });

  test('PUT clamps over-long tournament, player, and player-list names in stored data and display column', async () => {
    const store = createMemorySyncStore();
    const alice = client(depsFor(ALICE, store), ALICE);

    const overTournament = tournamentData('t-cap', `${'T'.repeat(MAX_SYNC_NAME_LENGTH - 1)}🏆extra`, {
      players: [
        { id: 'p1', name: 'P'.repeat(MAX_SYNC_NAME_LENGTH + 80), seed: 1 },
        { id: 'p2', name: `${'Q'.repeat(MAX_SYNC_NAME_LENGTH - 1)}😀tail`, seed: 2 },
      ],
    });
    const normalizedT = normalizeSyncData('tournaments', 't-cap', overTournament);
    expect(normalizedT?.name).toBe('T'.repeat(MAX_SYNC_NAME_LENGTH - 1));
    expect((normalizedT?.data as { name: string; players: Array<{ name: string }> }).name).toBe(
      'T'.repeat(MAX_SYNC_NAME_LENGTH - 1)
    );
    expect((normalizedT?.data as { players: Array<{ name: string }> }).players.map((p) => p.name)).toEqual([
      'P'.repeat(MAX_SYNC_NAME_LENGTH),
      'Q'.repeat(MAX_SYNC_NAME_LENGTH - 1),
    ]);

    const createdT = await alice.put('tournaments', 't-cap', overTournament, null);
    expect(createdT.status).toBe(201);
    const storedT = await store.get('tournaments', ALICE, 't-cap');
    expect(storedT?.name).toBe('T'.repeat(MAX_SYNC_NAME_LENGTH - 1));
    expect((storedT?.data as { name: string }).name).toBe('T'.repeat(MAX_SYNC_NAME_LENGTH - 1));
    expect((storedT?.data as { players: Array<{ name: string }> }).players.map((p) => p.name)).toEqual([
      'P'.repeat(MAX_SYNC_NAME_LENGTH),
      'Q'.repeat(MAX_SYNC_NAME_LENGTH - 1),
    ]);

    // Subsequent update with another over-long name also clamps stored data
    const v1 = await revisionOf(createdT);
    const updatedT = await alice.put(
      'tournaments',
      't-cap',
      tournamentData('t-cap', 'U'.repeat(MAX_SYNC_NAME_LENGTH + 40), {
        players: [
          { id: 'p1', name: 'V'.repeat(MAX_SYNC_NAME_LENGTH + 40), seed: 1 },
          { id: 'p2', name: 'Bob', seed: 2 },
        ],
      }),
      v1
    );
    expect(updatedT.status).toBe(200);
    const storedT2 = await store.get('tournaments', ALICE, 't-cap');
    expect(storedT2?.name).toBe('U'.repeat(MAX_SYNC_NAME_LENGTH));
    expect((storedT2?.data as { name: string }).name).toBe('U'.repeat(MAX_SYNC_NAME_LENGTH));
    expect((storedT2?.data as { players: Array<{ name: string }> }).players[0].name).toBe('V'.repeat(MAX_SYNC_NAME_LENGTH));

    const overList = {
      ...playerListData('l-cap', 'L'.repeat(MAX_SYNC_NAME_LENGTH + 60)),
      players: [
        { name: `${'R'.repeat(MAX_SYNC_NAME_LENGTH - 1)}😀more` },
        { name: 'S'.repeat(MAX_SYNC_NAME_LENGTH + 20) },
      ],
    };
    const createdL = await alice.put('player-lists', 'l-cap', overList, null);
    expect(createdL.status).toBe(201);
    const storedL = await store.get('player-lists', ALICE, 'l-cap');
    expect(storedL?.name).toBe('L'.repeat(MAX_SYNC_NAME_LENGTH));
    expect((storedL?.data as { name: string }).name).toBe('L'.repeat(MAX_SYNC_NAME_LENGTH));
    expect((storedL?.data as { players: Array<{ name: string }> }).players.map((p) => p.name)).toEqual([
      'R'.repeat(MAX_SYNC_NAME_LENGTH - 1),
      'S'.repeat(MAX_SYNC_NAME_LENGTH),
    ]);
  });
});

describe('sync validation limits', () => {
  function spyStoreDeps() {
    let getStoreCalls = 0;
    let dbCalls = 0;
    const spyStore: SyncStore = {
      list: async () => ((dbCalls++), []),
      get: async () => ((dbCalls++), null),
      insert: async () => ((dbCalls++), null),
      update: async () => ((dbCalls++), null),
      remove: async () => ((dbCalls++), false),
    };
    return {
      deps: {
        getUserId: async () => ALICE,
        getStore: () => {
          getStoreCalls++;
          return spyStore;
        },
      },
      getStoreCalls: () => getStoreCalls,
      dbCalls: () => dbCalls,
    };
  }

  test('rejects over-count payloads under 2 MB with 413 before element validation or store access', async () => {
    const playerSpy = spyOn(PlayerSchema, 'safeParse');
    const matchSpy = spyOn(MatchSchema, 'safeParse');
    const entrySpy = spyOn(PlayerListEntrySchema, 'safeParse');
    try {
      const cases: Array<{ collection: 'tournaments' | 'player-lists'; id: string; data: unknown }> = [
        {
          collection: 'tournaments',
          id: 't-over-players',
          data: tournamentData('t-over-players', 'Over Players', {
            players: Array(MAX_TOURNAMENT_PLAYERS + 1).fill(0),
            matches: [],
          }),
        },
        {
          collection: 'tournaments',
          id: 't-over-matches',
          data: tournamentData('t-over-matches', 'Over Matches', {
            matches: Array(50_000).fill(0),
          }),
        },
        {
          collection: 'tournaments',
          id: 't-over-total',
          data: tournamentData('t-over-total', 'Over Total', {
            players: Array(MAX_TOURNAMENT_PLAYERS).fill(0),
            matches: Array(MAX_TOURNAMENT_TOTAL_ITEMS - MAX_TOURNAMENT_PLAYERS + 1).fill(0),
          }),
        },
        {
          collection: 'player-lists',
          id: 'l-over-players',
          data: {
            ...playerListData('l-over-players', 'Over List'),
            players: Array(50_000).fill(0),
          },
        },
      ];

      for (const c of cases) {
        const serialized = JSON.stringify({ data: c.data, base: null });
        expect(Buffer.byteLength(serialized, 'utf8')).toBeLessThan(MAX_SYNC_BODY_BYTES);

        const spy = spyStoreDeps();
        const res = await putRecord(
          spy.deps,
          c.collection,
          c.id,
          new Request(`http://localhost${path(c.collection, c.id)}`, {
            method: 'PUT',
            body: serialized,
            headers: { 'Content-Type': 'application/json', [SYNC_USER_HEADER]: ALICE },
          })
        );

        expect(res.status).toBe(413);
        expect(await res.json()).toEqual({ error: 'too-large' });
        expect(spy.getStoreCalls()).toBe(0);
        expect(spy.dbCalls()).toBe(0);
      }

      expect(playerSpy).toHaveBeenCalledTimes(0);
      expect(matchSpy).toHaveBeenCalledTimes(0);
      expect(entrySpy).toHaveBeenCalledTimes(0);
    } finally {
      playerSpy.mockRestore();
      matchSpy.mockRestore();
      entrySpy.mockRestore();
    }
  });

  test('stops on the first invalid element for under-cap collections without accessing the store', async () => {
    const matchSpy = spyOn(MatchSchema, 'safeParse');
    const entrySpy = spyOn(PlayerListEntrySchema, 'safeParse');
    try {
      const spy = spyStoreDeps();
      const badTournament = tournamentData('t-many-invalid', 'Invalid Matches', {
        matches: Array(Math.min(5000, MAX_TOURNAMENT_MATCHES)).fill({}),
      });
      const tRes = await putRecord(
        spy.deps,
        'tournaments',
        't-many-invalid',
        request('PUT', path('tournaments', 't-many-invalid'), { data: badTournament, base: null }, ALICE)
      );
      expect(tRes.status).toBe(400);
      expect(await tRes.json()).toEqual({ error: 'invalid-data' });
      expect(matchSpy).toHaveBeenCalledTimes(1);
      expect(spy.getStoreCalls()).toBe(0);
      expect(spy.dbCalls()).toBe(0);

      const badList = {
        ...playerListData('l-many-invalid', 'Invalid List'),
        players: Array(MAX_PLAYER_LIST_PLAYERS).fill({}),
      };
      const lRes = await putRecord(
        spy.deps,
        'player-lists',
        'l-many-invalid',
        request('PUT', path('player-lists', 'l-many-invalid'), { data: badList, base: null }, ALICE)
      );
      expect(lRes.status).toBe(400);
      expect(await lRes.json()).toEqual({ error: 'invalid-data' });
      expect(entrySpy).toHaveBeenCalledTimes(1);
      expect(spy.getStoreCalls()).toBe(0);
      expect(spy.dbCalls()).toBe(0);
    } finally {
      matchSpy.mockRestore();
      entrySpy.mockRestore();
    }
  });

  test('syncs the largest supported tournaments and player lists within body and collection limits', async () => {
    const store = createMemorySyncStore();
    const alice = client(depsFor(ALICE, store), ALICE);

    // Max-size Round Robin (64 players, 63 rounds, 2,016 completed matches)
    const rrPlayers = Array.from({ length: MAX_ROUND_ROBIN_PLAYERS }, (_, i) => ({
      id: `rr-p${i + 1}`,
      name: `Player ${i + 1}`,
      seed: i + 1,
    }));
    const rrMatches = generateBracket(rrPlayers, 'round-robin').map((match) => ({
      ...match,
      player1Score: 2,
      player2Score: 1,
      winnerId: match.player1Id,
    }));
    const rrPayload = tournamentData('rr-max', 'Max Round Robin', {
      format: 'round-robin',
      status: 'completed',
      completedAt: '2026-01-02T00:00:00.000Z',
      players: rrPlayers,
      matches: rrMatches,
    });
    expect(Buffer.byteLength(JSON.stringify({ data: rrPayload, base: null }), 'utf8')).toBeLessThan(MAX_SYNC_BODY_BYTES);
    expect((await alice.put('tournaments', 'rr-max', rrPayload, null)).status).toBe(201);

    // Largest supported Double Elimination (1,024 players, 2,047 matches)
    const maxPlayers = Array.from({ length: MAX_TOURNAMENT_PLAYERS }, (_, i) => ({
      id: `de-p${i + 1}`,
      name: `Player ${i + 1}`,
      seed: i + 1,
    }));
    const deMatches = generateBracket(maxPlayers, 'double-elimination');
    const dePayload = tournamentData('de-max', 'Max Double Elimination', {
      format: 'double-elimination',
      status: 'active',
      players: maxPlayers,
      matches: deMatches,
    });
    expect(Buffer.byteLength(JSON.stringify({ data: dePayload, base: null }), 'utf8')).toBeLessThan(MAX_SYNC_BODY_BYTES);
    expect((await alice.put('tournaments', 'de-max', dePayload, null)).status).toBe(201);

    // Largest supported fixed-round Swiss (1,024 players, 10 rounds, 5,120 matches)
    const swissMatches = [];
    for (let round = 1; round <= MAX_SWISS_CONFIGURED_ROUNDS; round++) {
      for (let i = 0; i < MAX_TOURNAMENT_PLAYERS / 2; i++) {
        swissMatches.push({
          id: `sw-r${round}-m${i + 1}`,
          bracket: 'swiss' as const,
          round,
          position: i + 1,
          player1Id: maxPlayers[i * 2].id,
          player2Id: maxPlayers[i * 2 + 1].id,
          player1Score: 2,
          player2Score: 1,
          winnerId: maxPlayers[i * 2].id,
          isBye: false,
          nextMatchId: null,
          nextMatchPosition: null,
          loserNextMatchId: null,
          loserNextMatchPosition: null,
        });
      }
    }
    const swissPayload = tournamentData('swiss-max', 'Max Swiss', {
      format: 'swiss',
      formatConfig: { numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS },
      status: 'completed',
      completedAt: '2026-01-02T00:00:00.000Z',
      currentSwissRound: MAX_SWISS_CONFIGURED_ROUNDS,
      players: maxPlayers,
      matches: swissMatches,
    });
    expect(Buffer.byteLength(JSON.stringify({ data: swissPayload, base: null }), 'utf8')).toBeLessThan(MAX_SYNC_BODY_BYTES);
    expect((await alice.put('tournaments', 'swiss-max', swissPayload, null)).status).toBe(201);

    // Largest supported Player List (1,024 players)
    const maxList = {
      ...playerListData('list-max', 'Max List'),
      players: maxPlayers.map((p) => ({ name: p.name })),
    };
    expect((await alice.put('player-lists', 'list-max', maxList, null)).status).toBe(201);
  });

  test('syncs the largest allowed fully scored tournament for every format with UUID ids and max-length names', async () => {
    expect(MAX_SYNC_BODY_BYTES).toBeLessThan(4_000_000);

    const store = createMemorySyncStore();
    const deps = depsFor(ALICE, store);

    const makeUuidPlayers = (count: number): Player[] =>
      Array.from({ length: count }, (_, idx) => ({
        id: uuidv4(),
        name: `Player ${String(idx + 1).padStart(4, '0')} ${'A'.repeat(MAX_SYNC_NAME_LENGTH - 12)}`,
        seed: idx + 1,
        wins: 10,
        losses: 10,
      }));

    const scoreEliminationMatches = (rawMatches: Match[]): Match[] => {
      const matches = rawMatches.map((m) => ({ ...m }));
      const byId = new Map(matches.map((m) => [m.id, m]));
      const place = (source: Match, targetId: string | null, path: 'winner' | 'loser', playerId: string | null) => {
        if (!targetId || !playerId) return;
        const target = byId.get(targetId);
        if (!target) return;
        if (target.bracket === 'grand-finals') {
          if (target.round !== 1) return;
          if (source.bracket === 'winners' && path === 'winner') target.player1Id = playerId;
          else target.player2Id = playerId;
          return;
        }
        if (target.bracket === 'losers' && target.round % 2 === 0) {
          if (path === 'loser') target.player2Id = playerId;
          else target.player1Id = playerId;
          return;
        }
        if (source.position % 2 === 1) target.player1Id = playerId;
        else target.player2Id = playerId;
      };

      const bracketOrder: Record<Match['bracket'], number> = {
        winners: 0,
        losers: 1,
        'grand-finals': 2,
        'round-robin': 0,
        swiss: 0,
        group: 0,
      };
      const sorted = [...matches].sort(
        (a, b) => bracketOrder[a.bracket] - bracketOrder[b.bracket] || a.round - b.round || a.position - b.position
      );

      for (const match of sorted) {
        if (match.isBye) continue;
        if (!match.player1Id || !match.player2Id) continue;
        // Let losers-bracket champion win GF1 so bracket reset (GF2) is also played and scored
        const losersChampWins = match.bracket === 'grand-finals' && match.round === 1;
        match.player1Score = losersChampWins ? 88 : 99;
        match.player2Score = losersChampWins ? 99 : 88;
        match.winnerId = losersChampWins ? match.player2Id : match.player1Id;
        match.isForfeited = false;
        match.notes = '';
        const loserId = match.winnerId === match.player1Id ? match.player2Id : match.player1Id;
        place(match, match.nextMatchId, 'winner', match.winnerId);
        place(match, match.loserNextMatchId, 'loser', loserId);
        if (match.bracket === 'grand-finals' && match.round === 1 && match.nextMatchId) {
          const reset = byId.get(match.nextMatchId);
          if (reset) {
            reset.player1Id = match.player1Id;
            reset.player2Id = match.player2Id;
          }
        }
      }
      return matches;
    };

    const scoreFlatMatches = (rawMatches: Match[]): Match[] =>
      rawMatches.map((m) => ({
        ...m,
        player1Score: m.isBye ? null : 99,
        player2Score: m.isBye ? null : 88,
        winnerId: m.player1Id ?? m.player2Id,
        isForfeited: false,
        notes: '',
      }));

    const buildMaxTournament = (
      label: string,
      format: TournamentFormat,
      formatConfig?: TournamentFormatConfig
    ): { label: string; tournament: Tournament } => {
      const maxPlayers = getMaxPlayersForFormat(format, formatConfig);
      const players = makeUuidPlayers(maxPlayers);
      let matches: Match[] = [];
      let extra: Partial<Tournament> = {};

      if (format === 'single-elimination' || format === 'double-elimination') {
        matches = scoreEliminationMatches(generateBracket(players, format));
      } else if (format === 'round-robin') {
        matches = scoreFlatMatches(generateBracket(players, 'round-robin'));
      } else if (format === 'swiss' && formatConfig?.winsToQualify === undefined) {
        const totalRounds = formatConfig?.numberOfRounds ?? MAX_SWISS_CONFIGURED_ROUNDS;
        matches = scoreFlatMatches(generateBracket(players, 'swiss', formatConfig));
        for (let round = 1; round < totalRounds; round++) {
          matches = matches.concat(scoreFlatMatches(generateSwissNextRound(players, matches, round, formatConfig)));
        }
        extra = { currentSwissRound: totalRounds };
      } else if (format === 'swiss' && formatConfig?.winsToQualify !== undefined) {
        const wins = new Map(players.map((p) => [p.id, 0]));
        const scoreSwissRound = (roundMatches: Match[]): Match[] =>
          roundMatches.map((m) => {
            const winnerId = m.player1Id ?? m.player2Id;
            if (winnerId) wins.set(winnerId, (wins.get(winnerId) ?? 0) + 1);
            return {
              ...m,
              player1Score: m.isBye ? null : 99,
              player2Score: m.isBye ? null : 88,
              winnerId,
              isForfeited: false,
              notes: '',
            };
          });
        let round = 1;
        matches = scoreSwissRound(generateBracket(players, 'swiss', formatConfig));
        const targetQualifiers = formatConfig.qualifyingPlayers ?? 8;
        while (players.filter((p) => (wins.get(p.id) ?? 0) >= formatConfig.winsToQualify!).length < targetQualifiers) {
          const next = generateSwissNextRound(players, matches, round, formatConfig);
          if (next.length === 0) break;
          round++;
          matches = matches.concat(scoreSwissRound(next));
        }
        const qualified = players.filter((p) => (wins.get(p.id) ?? 0) >= formatConfig.winsToQualify!);
        const knockout = scoreEliminationMatches(generateKnockoutFromSwiss(qualified));
        matches = [...matches, ...knockout];
        extra = { currentSwissRound: round, swissQualificationComplete: true };
      } else if (format === 'group-knockout') {
        const groupMatches = scoreFlatMatches(generateBracket(players, 'group-knockout', formatConfig));
        const groupByPlayer = new Map<string, string>();
        for (const match of groupMatches) {
          if (match.groupId) {
            if (match.player1Id) groupByPlayer.set(match.player1Id, match.groupId);
            if (match.player2Id) groupByPlayer.set(match.player2Id, match.groupId);
          }
        }
        for (const player of players) {
          player.groupId = groupByPlayer.get(player.id);
        }
        const knockoutMatches = scoreEliminationMatches(
          generateKnockoutFromGroups(players, groupMatches, formatConfig)
        );
        matches = [...groupMatches, ...knockoutMatches];
        extra = { groupStageComplete: true };
      }

      const tournament: Tournament = {
        id: uuidv4(),
        name: `${label} ${'T'.repeat(MAX_SYNC_NAME_LENGTH - label.length - 1)}`,
        format,
        ...(formatConfig ? { formatConfig } : {}),
        status: 'completed',
        players,
        matches,
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        completedAt: new Date('2026-01-02T00:00:00.000Z'),
        ...extra,
      };
      return { label, tournament };
    };

    const cases = [
      buildMaxTournament('Single Elim Max', 'single-elimination'),
      buildMaxTournament('Double Elim Max', 'double-elimination'),
      buildMaxTournament('Round Robin Max', 'round-robin'),
      buildMaxTournament('Swiss Fixed Max', 'swiss', { numberOfRounds: MAX_SWISS_CONFIGURED_ROUNDS }),
      buildMaxTournament('Swiss Qual Max', 'swiss', { winsToQualify: 10, qualifyingPlayers: 8 }),
      buildMaxTournament('Group KO 4g Max', 'group-knockout', {
        groupCount: 4,
        advancePerGroup: 2,
        knockoutFormat: 'single-elimination',
      }),
      buildMaxTournament('Group KO 8g Max', 'group-knockout', {
        groupCount: 8,
        advancePerGroup: 4,
        knockoutFormat: 'single-elimination',
      }),
    ];

    for (const { tournament } of cases) {
      const initialData = serializeTournament({ ...tournament, status: 'draft', completedAt: null, matches: [] });
      const createRes = await putRecord(
        deps,
        'tournaments',
        tournament.id,
        request('PUT', path('tournaments', tournament.id), { data: initialData, base: null }, ALICE)
      );
      expect(createRes.status).toBe(201);
      const base = await revisionOf(createRes);

      const fullData = serializeTournament(tournament);
      const updatePayload = {
        data: fullData,
        base,
        editedAt: '2026-01-02T12:00:00.000Z',
      };
      const serializedBody = JSON.stringify(updatePayload);
      expect(Buffer.byteLength(serializedBody, 'utf8')).toBeLessThan(MAX_SYNC_BODY_BYTES);

      const updateRes = await putRecord(
        deps,
        'tournaments',
        tournament.id,
        new Request(`http://localhost${path('tournaments', tournament.id)}`, {
          method: 'PUT',
          body: serializedBody,
          headers: { 'Content-Type': 'application/json', [SYNC_USER_HEADER]: ALICE },
        })
      );
      expect(updateRes.status).toBe(200);
      const stored = await store.get('tournaments', ALICE, tournament.id);
      expect(stored?.version).toBe(2);
    }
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
  test('are dynamic and use the session-checked handlers with the request', () => {
    for (const file of ['app/api/sync/[collection]/route.ts', 'app/api/sync/[collection]/[id]/route.ts']) {
      const source = readFileSync(file, 'utf8');
      expect(source).toContain("export const dynamic = 'force-dynamic'");
      expect(source).toContain('serverSyncDeps');
      expect(source).not.toContain('_request');
    }
  });
});
