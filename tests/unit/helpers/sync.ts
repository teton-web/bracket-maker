import { createSyncApi } from '@/lib/sync/api';
import { deleteRecord, getRecord, listRecords, putRecord, type SyncDeps } from '@/lib/sync/handlers';
import type { SyncApi } from '@/lib/sync/runner';
import type { SyncStore } from '@/lib/sync/store';
import { SYNC_USER_HEADER } from '@/lib/sync/types';

export function tournamentData(id: string, name = `Tournament ${id}`, extra: Record<string, unknown> = {}) {
  return {
    id,
    name,
    format: 'single-elimination',
    status: 'draft',
    players: [
      { id: `${id}-p1`, name: 'Ann', seed: 1 },
      { id: `${id}-p2`, name: 'Bob', seed: 2 },
    ],
    matches: [],
    createdAt: '2026-11-01T12:00:00.000Z',
    completedAt: null,
    ...extra,
  };
}

export function playerListData(id: string, name = `List ${id}`) {
  return {
    id,
    name,
    players: [{ name: 'Ann' }, { name: 'Bob' }],
    createdAt: '2026-11-01T12:00:00.000Z',
    updatedAt: '2026-11-01T12:00:00.000Z',
  };
}

export function depsFor(userId: string | null, store: SyncStore | null): SyncDeps {
  return { getUserId: async () => userId, getStore: () => store };
}

/** A sync API request as the browser client sends it for `user` (X-Sync-User header). */
export function request(method: string, path: string, body?: unknown, user: string | null = null): Request {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (user !== null) headers[SYNC_USER_HEADER] = user;
  return new Request(`http://localhost${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/**
 * The real browser client (lib/sync/api.ts) for `clientUser`, wired to the real route
 * handlers in-process; `deps` decides who the server thinks is signed in.
 * `online: false` makes every request fail like a dropped connection.
 */
export function inProcessApi(deps: SyncDeps, clientUser: string, options: { online?: () => boolean } = {}): SyncApi {
  return createSyncApi(clientUser, async (url, init) => {
    if (options.online && !options.online()) throw new TypeError('Failed to fetch');
    const req = new Request(`http://localhost${url}`, init);
    const [, , , collection, rawId] = new URL(req.url).pathname.split('/');
    const id = rawId === undefined ? undefined : decodeURIComponent(rawId);
    if (id === undefined) return listRecords(deps, collection, req);
    if (req.method === 'GET') return getRecord(deps, collection, id, req);
    if (req.method === 'PUT') return putRecord(deps, collection, id, req);
    if (req.method === 'DELETE') return deleteRecord(deps, collection, id, req);
    return new Response(null, { status: 405 });
  });
}
