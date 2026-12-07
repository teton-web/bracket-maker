import { describe, expect, test } from 'bun:test';
import { DrizzleQueryError } from 'drizzle-orm';
import type { Database } from '@/lib/db/client';
import { StoreError, safeDbErrorCode, statusForDbErrorCode } from '@/lib/db/errors';
import { createDrizzleShareStore } from '@/lib/share/drizzle-store';
import { SHARE_USER_HEADER, createShare, listShares, revokeShare, revokeShareRequest } from '@/lib/share/handlers';
import { loadSharedTournament } from '@/lib/share/server';
import { createDrizzleSyncStore } from '@/lib/sync/drizzle-store';
import { deleteRecord, getRecord, listRecords, putRecord } from '@/lib/sync/handlers';
import { SYNC_USER_HEADER } from '@/lib/sync/types';
import { tournamentData } from './helpers/sync';

const SECRET_TOURNAMENT_NAME = 'Private Invitational 2026';
const SECRET_PLAYER = 'Sensitive Player Name';
const SECRET_SLUG = 'AbCdEfGhIjKlMnOpQrStUv';
const SECRET_OWNER = 'owner-id-private-99';

function failingDb(error: unknown): Database {
  const reject = () => Promise.reject(error);
  const chain: Record<string, unknown> = {
    from: () => chain,
    innerJoin: () => chain,
    where: () => chain,
    orderBy: reject,
    limit: reject,
    values: () => chain,
    set: () => chain,
    onConflictDoNothing: () => chain,
    returning: reject,
  };
  return {
    select: () => chain,
    insert: () => chain,
    update: () => chain,
    delete: () => chain,
  } as unknown as Database;
}

function drizzleFailure(cause: unknown): DrizzleQueryError {
  const payload = JSON.stringify({
    id: 't1',
    name: SECRET_TOURNAMENT_NAME,
    players: [{ id: 'p1', name: SECRET_PLAYER, seed: 1 }],
  });
  return new DrizzleQueryError(
    'insert into "tournaments" ("id", "owner_id", "name", "data") values ($1, $2, $3, $4)',
    ['t1', SECRET_OWNER, SECRET_TOURNAMENT_NAME, payload, SECRET_SLUG],
    cause
  );
}

function assertNoSensitiveData(text: string) {
  expect(text).not.toContain(SECRET_TOURNAMENT_NAME);
  expect(text).not.toContain(SECRET_PLAYER);
  expect(text).not.toContain(SECRET_SLUG);
  expect(text).not.toContain(SECRET_OWNER);
  expect(text).not.toContain('Failed query');
  expect(text).not.toContain('params:');
  expect(text).not.toContain('insert into');
}

describe('safeDbErrorCode and status classification', () => {
  test('extracts valid SQLSTATE and transport codes and drops unsafe values', () => {
    expect(safeDbErrorCode(drizzleFailure(Object.assign(new Error('dup'), { code: '23505' })))).toBe('23505');
    expect(safeDbErrorCode(drizzleFailure(Object.assign(new Error('conn'), { code: '08006' })))).toBe('08006');
    expect(safeDbErrorCode(drizzleFailure(Object.assign(new Error('refused'), { code: 'ECONNREFUSED' })))).toBe(
      'ECONNREFUSED'
    );
    expect(safeDbErrorCode(drizzleFailure(new TypeError('fetch failed')))).toBe('NETWORK_ERROR');
    expect(safeDbErrorCode(drizzleFailure(Object.assign(new Error('bad'), { code: `slug=${SECRET_SLUG}` })))).toBe(
      'UNKNOWN'
    );
    expect(safeDbErrorCode('plain string')).toBe('UNKNOWN');
  });

  test('maps connection and resource codes to 503 and other failures to 500', () => {
    expect(statusForDbErrorCode('08006')).toBe(503);
    expect(statusForDbErrorCode('53300')).toBe(503);
    expect(statusForDbErrorCode('57P01')).toBe(503);
    expect(statusForDbErrorCode('ECONNREFUSED')).toBe(503);
    expect(statusForDbErrorCode('NETWORK_ERROR')).toBe(503);
    expect(statusForDbErrorCode('23505')).toBe(500);
    expect(statusForDbErrorCode('UNKNOWN')).toBe(500);
  });
});

describe('Drizzle store error boundary', () => {
  test('sync store logs only operation and safe code without query params and throws StoreError', async () => {
    const cause = Object.assign(new Error(`Key (name)=(${SECRET_TOURNAMENT_NAME}) failed`), {
      code: '23505',
      detail: `Key (owner_id)=(${SECRET_OWNER}) already exists`,
    });
    const logs: string[] = [];
    const store = createDrizzleSyncStore(failingDb(drizzleFailure(cause)), (msg) => logs.push(msg));
    const sample = { id: 't1', name: SECRET_TOURNAMENT_NAME, data: tournamentData('t1', SECRET_TOURNAMENT_NAME) };
    const rev = { version: 1, createdAt: '2026-11-01T00:00:00.000Z' };

    const ops: [string, () => Promise<unknown>][] = [
      ['sync.list', () => store.list('tournaments', SECRET_OWNER)],
      ['sync.get', () => store.get('tournaments', SECRET_OWNER, 't1')],
      ['sync.insert', () => store.insert('tournaments', SECRET_OWNER, sample)],
      ['sync.update', () => store.update('tournaments', SECRET_OWNER, sample, rev)],
      ['sync.remove', () => store.remove('tournaments', SECRET_OWNER, 't1', rev)],
    ];

    for (const [opName, run] of ops) {
      logs.length = 0;
      let caught: unknown;
      try {
        await run();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StoreError);
      const storeErr = caught as StoreError;
      expect(storeErr.operation).toBe(opName);
      expect(storeErr.code).toBe('23505');
      expect(storeErr.status).toBe(500);
      expect(logs).toEqual([`[db] ${opName} failed (code=23505)`]);
      assertNoSensitiveData(logs.join('\n'));
      assertNoSensitiveData(storeErr.message);
    }
  });

  test('share store logs only operation and safe code without slugs or tournament data', async () => {
    const cause = Object.assign(new Error(`Connection closed while reading ${SECRET_SLUG}`), {
      code: '08006',
    });
    const logs: string[] = [];
    const store = createDrizzleShareStore(failingDb(drizzleFailure(cause)), (msg) => logs.push(msg));

    const ops: [string, () => Promise<unknown>][] = [
      ['share.ownsTournament', () => store.ownsTournament(SECRET_OWNER, 't1')],
      ['share.create', () => store.create(SECRET_OWNER, 't1', SECRET_SLUG)],
      ['share.listActive', () => store.listActive(SECRET_OWNER, 't1')],
      ['share.revoke', () => store.revoke(SECRET_OWNER, SECRET_SLUG)],
      ['share.resolve', () => store.resolve(SECRET_SLUG)],
    ];

    for (const [opName, run] of ops) {
      logs.length = 0;
      let caught: unknown;
      try {
        await run();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(StoreError);
      const storeErr = caught as StoreError;
      expect(storeErr.operation).toBe(opName);
      expect(storeErr.code).toBe('08006');
      expect(storeErr.status).toBe(503);
      expect(logs).toEqual([`[db] ${opName} failed (code=08006)`]);
      assertNoSensitiveData(logs.join('\n'));
      assertNoSensitiveData(storeErr.message);
    }
  });
});

describe('API handlers return generic 500 or 503 JSON on database errors', () => {
  test('sync handlers return generic 500 and 503 JSON without leaking query data', async () => {
    for (const [code, expectedStatus, expectedBody] of [
      ['23505', 500, { error: 'internal-error' }],
      ['ECONNREFUSED', 503, { error: 'service-unavailable' }],
    ] as const) {
      const logs: string[] = [];
      const store = createDrizzleSyncStore(
        failingDb(drizzleFailure(Object.assign(new Error('db fail'), { code }))),
        (msg) => logs.push(msg)
      );
      const deps = { getUserId: async () => SECRET_OWNER, getStore: () => store };

      const responses = [
        await listRecords(
          deps,
          'tournaments',
          new Request('http://localhost/api/sync/tournaments', { headers: { [SYNC_USER_HEADER]: SECRET_OWNER } })
        ),
        await getRecord(
          deps,
          'tournaments',
          't1',
          new Request('http://localhost/api/sync/tournaments/t1', { headers: { [SYNC_USER_HEADER]: SECRET_OWNER } })
        ),
        await putRecord(
          deps,
          'tournaments',
          't1',
          new Request('http://localhost/api/sync/tournaments/t1', {
            method: 'PUT',
            headers: { [SYNC_USER_HEADER]: SECRET_OWNER, 'Content-Type': 'application/json' },
            body: JSON.stringify({ data: tournamentData('t1', SECRET_TOURNAMENT_NAME), base: null }),
          })
        ),
        await deleteRecord(
          deps,
          'tournaments',
          't1',
          new Request('http://localhost/api/sync/tournaments/t1', {
            method: 'DELETE',
            headers: { [SYNC_USER_HEADER]: SECRET_OWNER },
          })
        ),
      ];

      for (const response of responses) {
        expect(response.status).toBe(expectedStatus);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const text = await response.text();
        assertNoSensitiveData(text);
        expect(JSON.parse(text)).toEqual(expectedBody);
      }
      assertNoSensitiveData(logs.join('\n'));
    }
  });

  test('share handlers return generic 500/503 JSON and public share loader fails closed to null', async () => {
    for (const [code, expectedStatus, expectedBody] of [
      ['23503', 500, { error: 'internal-error' }],
      ['08006', 503, { error: 'service-unavailable' }],
    ] as const) {
      const logs: string[] = [];
      const store = createDrizzleShareStore(
        failingDb(drizzleFailure(Object.assign(new Error('db fail'), { code }))),
        (msg) => logs.push(msg)
      );
      const deps = { getUserId: async () => SECRET_OWNER, getStore: () => store };

      const responses = [
        await listShares(
          deps,
          new Request('http://localhost/api/shares?tournamentId=t1', {
            headers: { [SHARE_USER_HEADER]: SECRET_OWNER },
          })
        ),
        await createShare(
          deps,
          new Request('http://localhost/api/shares', {
            method: 'POST',
            headers: {
              Origin: 'http://localhost',
              'Content-Type': 'application/json',
              [SHARE_USER_HEADER]: SECRET_OWNER,
            },
            body: JSON.stringify({ tournamentId: 't1' }),
          })
        ),
        await revokeShareRequest(
          deps,
          new Request('http://localhost/api/shares', {
            method: 'DELETE',
            headers: {
              Origin: 'http://localhost',
              'Content-Type': 'application/json',
              [SHARE_USER_HEADER]: SECRET_OWNER,
            },
            body: JSON.stringify({ slug: SECRET_SLUG }),
          })
        ),
        await revokeShare(deps, SECRET_SLUG),
      ];

      for (const response of responses) {
        expect(response.status).toBe(expectedStatus);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const text = await response.text();
        assertNoSensitiveData(text);
        expect(JSON.parse(text)).toEqual(expectedBody);
      }

      expect(await loadSharedTournament(SECRET_SLUG, () => store)).toBeNull();
      assertNoSensitiveData(logs.join('\n'));
    }
  });
});
