import { storeErrorResponse } from '@/lib/db/errors';
import { readTextWithLimit } from '@/lib/http/body-limit';
import {
  PlayerListSchema,
  TournamentSchema,
  checkSyncCollectionCounts,
  clampName,
  clampRecordNames,
} from '@/lib/validators';
import type { Revision } from '@/lib/sync/engine';
import type { SyncStore } from '@/lib/sync/store';
import {
  MAX_SYNC_BODY_BYTES,
  MAX_SYNC_NAME_LENGTH,
  SYNC_ID_PATTERN,
  SYNC_USER_HEADER,
  isSyncCollection,
  type SyncCollection,
} from '@/lib/sync/types';

/**
 * Request handling for /api/sync/[collection] and /api/sync/[collection]/[id] (BM-8).
 * The session and the store are injected (lib/sync/server-deps.ts in the app, a fake
 * session and lib/sync/memory-store.ts in the unit tests).
 *
 * Responses:
 * - 413 on PUT when the request body exceeds the size limit, checked before session lookup.
 * - 401 without a session, checked before authorization or storage.
 * - 403 when the X-Sync-User header doesn't name the signed-in user: the client started
 *   that work for another account (signed out or switched mid-sync), so nothing it planned
 *   may land in this one.
 * - 404 for an unknown collection, a malformed id, or an id the caller doesn't own.
 *   Rows are scoped to the owner, so another account's row looks exactly like a missing one.
 * - 503 when the database isn't configured (no DATABASE_URL): the client keeps data local.
 * - 409 `{ error: 'version-conflict', record }` when a write names a revision that isn't
 *   the stored one; the client settles it by last-write-wins (lib/sync/engine.ts).
 */
export interface SyncDeps {
  getUserId(): Promise<string | null>;
  getStore(): SyncStore | null;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function error(code: string, status: number): Response {
  return json({ error: code }, status);
}

type AuthContext = { ownerId: string; collection: SyncCollection };
type Context = AuthContext & { store: SyncStore };

async function authenticate(deps: SyncDeps, collection: string, request: Request): Promise<AuthContext | Response> {
  const ownerId = await deps.getUserId();
  if (!ownerId) return error('unauthorized', 401);
  if (request.headers.get(SYNC_USER_HEADER) !== ownerId) return error('user-mismatch', 403);
  if (!isSyncCollection(collection)) return error('not-found', 404);
  return { ownerId, collection };
}

async function open(deps: SyncDeps, collection: string, request: Request): Promise<Context | Response> {
  const auth = await authenticate(deps, collection, request);
  if (auth instanceof Response) return auth;
  const store = deps.getStore();
  if (!store) return error('sync-unavailable', 503);
  return { ...auth, store };
}

/**
 * Validate `data` for `collection` and `id`, clamping tournament, player, and
 * player-list names to `MAX_SYNC_NAME_LENGTH` in both the display column and
 * stored `data`. Returns null when `data` isn't a valid record with this id.
 */
export function normalizeSyncData(
  collection: SyncCollection,
  id: string,
  data: unknown
): { name: string; data: unknown } | null {
  if (checkSyncCollectionCounts(collection, data)) return null;
  const result = collection === 'tournaments' ? TournamentSchema.safeParse(data) : PlayerListSchema.safeParse(data);
  if (!result.success || result.data.id !== id) return null;
  return {
    name: clampName(result.data.name, MAX_SYNC_NAME_LENGTH),
    data: clampRecordNames(data),
  };
}

/** The record's display name, or null when `data` isn't a valid record with this id. */
export function validateSyncData(collection: SyncCollection, id: string, data: unknown): string | null {
  return normalizeSyncData(collection, id, data)?.name ?? null;
}

/** A revision from the client: a positive integer version and an ISO createdAt. */
export function parseRevision(version: unknown, createdAt: unknown): Revision | null {
  const v = typeof version === 'string' && version.trim() !== '' ? Number(version) : version;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) return null;
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) return null;
  return { version: v, createdAt: new Date(createdAt).toISOString() };
}

export async function listRecords(deps: SyncDeps, collection: string, request: Request): Promise<Response> {
  const ctx = await open(deps, collection, request);
  if (ctx instanceof Response) return ctx;
  try {
    return json({ records: await ctx.store.list(ctx.collection, ctx.ownerId) });
  } catch (err) {
    return storeErrorResponse('sync.list', err);
  }
}

export async function getRecord(deps: SyncDeps, collection: string, id: string, request: Request): Promise<Response> {
  const ctx = await open(deps, collection, request);
  if (ctx instanceof Response) return ctx;
  if (!SYNC_ID_PATTERN.test(id)) return error('not-found', 404);
  try {
    const record = await ctx.store.get(ctx.collection, ctx.ownerId, id);
    return record ? json({ record }) : error('not-found', 404);
  } catch (err) {
    return storeErrorResponse('sync.get', err);
  }
}

function parsePutBody(text: string): { data: unknown; base: Revision | null; editedAt?: Date } | Response {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return error('invalid-json', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return error('invalid-body', 400);
  const { data, base, editedAt } = body as { data?: unknown; base?: unknown; editedAt?: unknown };
  let revision: Revision | null = null;
  if (base !== null) {
    const b = base && typeof base === 'object' ? (base as { version?: unknown; createdAt?: unknown }) : null;
    revision = b ? parseRevision(b.version, b.createdAt) : null;
    if (!revision) return error('invalid-base', 400);
  }
  if (editedAt === undefined) return { data, base: revision };
  const edited = typeof editedAt === 'string' ? new Date(editedAt) : null;
  if (!edited || Number.isNaN(edited.getTime())) return error('invalid-edited-at', 400);
  return { data, base: revision, editedAt: edited };
}

/**
 * Create or replace a record. Body: `{ data, base, editedAt? }`.
 * - `base: null` creates it (201), or 409 when the caller already has this id.
 * - `base: { version, createdAt }` replaces that revision (200), or 409 when the stored
 *   revision differs. When the row is gone (deleted on another device) the write
 *   re-creates it (201): an edit is never dropped for a delete it didn't see.
 * `editedAt` (ISO) is when the client made the edit and becomes `updatedAt`, capped at
 * the server's clock. Last-write-wins compares edit times, so an older edit that synced
 * first doesn't beat a newer one that was still waiting to sync.
 */
export async function putRecord(deps: SyncDeps, collection: string, id: string, request: Request): Promise<Response> {
  const read = await readTextWithLimit(request, MAX_SYNC_BODY_BYTES);
  if (!read.ok) {
    return error(read.reason === 'too-large' ? 'too-large' : 'invalid-body', read.reason === 'too-large' ? 413 : 400);
  }
  const auth = await authenticate(deps, collection, request);
  if (auth instanceof Response) return auth;
  if (!SYNC_ID_PATTERN.test(id)) return error('not-found', 404);
  const body = parsePutBody(read.text);
  if (body instanceof Response) return body;
  if (checkSyncCollectionCounts(auth.collection, body.data)) return error('too-large', 413);
  const normalized = normalizeSyncData(auth.collection, id, body.data);
  if (normalized === null) return error('invalid-data', 400);

  const store = deps.getStore();
  if (!store) return error('sync-unavailable', 503);

  const write = { id, name: normalized.name, data: normalized.data, editedAt: body.editedAt };
  const { collection: c, ownerId } = auth;

  try {
    if (body.base) {
      const updated = await store.update(c, ownerId, write, body.base);
      if (updated) return json({ record: updated });
    }
    const current = body.base ? await store.get(c, ownerId, id) : null;
    if (current) return json({ error: 'version-conflict', record: current }, 409);

    const inserted = await store.insert(c, ownerId, write);
    if (inserted) return json({ record: inserted }, 201);
    // Someone else created it first (base null, or a re-create racing another write)
    const existing = await store.get(c, ownerId, id);
    return json({ error: 'version-conflict', record: existing }, 409);
  } catch (err) {
    return storeErrorResponse('sync.put', err);
  }
}

/**
 * Delete a record. `?version=n&createdAt=iso` deletes only that revision (409 with the
 * current record otherwise); without them the delete is unconditional. 404 when the
 * caller has no such row.
 */
export async function deleteRecord(deps: SyncDeps, collection: string, id: string, request: Request): Promise<Response> {
  const ctx = await open(deps, collection, request);
  if (ctx instanceof Response) return ctx;
  if (!SYNC_ID_PATTERN.test(id)) return error('not-found', 404);
  const params = new URL(request.url).searchParams;
  let expected: Revision | undefined;
  if (params.has('version') || params.has('createdAt')) {
    expected = parseRevision(params.get('version'), params.get('createdAt')) ?? undefined;
    if (!expected) return error('invalid-base', 400);
  }
  try {
    if (await ctx.store.remove(ctx.collection, ctx.ownerId, id, expected)) {
      return new Response(null, { status: 204, headers: NO_STORE });
    }
    const current = expected ? await ctx.store.get(ctx.collection, ctx.ownerId, id) : null;
    return current ? json({ error: 'version-conflict', record: current }, 409) : error('not-found', 404);
  } catch (err) {
    return storeErrorResponse('sync.delete', err);
  }
}
