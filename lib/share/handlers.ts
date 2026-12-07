import { storeErrorResponse } from '@/lib/db/errors';
import { readTextWithLimit } from '@/lib/http/body-limit';
import { isJsonContentType, isTrustedOrigin } from '@/lib/http/request-origin';
import { SHARE_USER_HEADER, createShareSlug, isShareSlug } from '@/lib/share/slug';
import type { ShareStore } from '@/lib/share/store';
import { SYNC_ID_PATTERN } from '@/lib/sync/types';

/** Largest POST/DELETE body accepted by /api/shares. */
export const MAX_SHARE_BODY_BYTES = 4_096;

export { SHARE_USER_HEADER };

/**
 * /api/shares (BM-9): the owner creates, lists and revokes read-only links to one of
 * their synced tournaments. Body-carrying routes enforce the byte limit before session
 * lookup; all routes check 401 without a session, 403 when the initiating account header
 * disagrees with the active session, 404 for anything the caller doesn't own (no
 * existence leak), and 503 without a database.
 */
export interface ShareDeps {
  getUserId(): Promise<string | null>;
  getStore(): ShareStore | null;
  newSlug?: () => string;
}

const NO_STORE = { 'Cache-Control': 'no-store' };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

function error(code: string, status: number): Response {
  return json({ error: code }, status);
}

async function open(
  deps: ShareDeps,
  request?: Request
): Promise<{ ownerId: string; store: ShareStore } | Response> {
  const ownerId = await deps.getUserId();
  if (!ownerId) return error('unauthorized', 401);
  if (request && request.headers.get(SHARE_USER_HEADER) !== ownerId) {
    return error('user-mismatch', 403);
  }
  const store = deps.getStore();
  if (!store) return error('sharing-unavailable', 503);
  return { ownerId, store };
}

/** GET /api/shares?tournamentId=... : active links for one of the caller's tournaments. */
export async function listShares(deps: ShareDeps, request: Request): Promise<Response> {
  const ctx = await open(deps, request);
  if (ctx instanceof Response) return ctx;
  const tournamentId = new URL(request.url).searchParams.get('tournamentId') ?? '';
  if (!SYNC_ID_PATTERN.test(tournamentId)) return error('not-found', 404);
  try {
    if (!(await ctx.store.ownsTournament(ctx.ownerId, tournamentId))) return error('not-found', 404);
    return json({ shares: await ctx.store.listActive(ctx.ownerId, tournamentId) });
  } catch (err) {
    return storeErrorResponse('share.list', err);
  }
}

/** POST /api/shares `{ tournamentId }`: a new link. The tournament must be synced to the caller's account. */
export async function createShare(deps: ShareDeps, request: Request): Promise<Response> {
  const read = await readTextWithLimit(request, MAX_SHARE_BODY_BYTES);
  if (!read.ok) {
    return error(read.reason === 'too-large' ? 'too-large' : 'invalid-body', read.reason === 'too-large' ? 413 : 400);
  }

  const ownerId = await deps.getUserId();
  if (!ownerId) return error('unauthorized', 401);
  if (!isTrustedOrigin(request)) return error('forbidden-origin', 403);
  if (!isJsonContentType(request)) return error('unsupported-media-type', 415);
  if (request.headers.get(SHARE_USER_HEADER) !== ownerId) return error('user-mismatch', 403);
  const store = deps.getStore();
  if (!store) return error('sharing-unavailable', 503);

  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return error('invalid-json', 400);
  }
  const tournamentId = body && typeof body === 'object' ? (body as { tournamentId?: unknown }).tournamentId : undefined;
  if (typeof tournamentId !== 'string' || !SYNC_ID_PATTERN.test(tournamentId)) return error('invalid-tournament-id', 400);
  try {
    if (!(await store.ownsTournament(ownerId, tournamentId))) return error('not-found', 404);
    const share = await store.create(ownerId, tournamentId, (deps.newSlug ?? createShareSlug)());
    return json({ share }, 201);
  } catch (err) {
    return storeErrorResponse('share.create', err);
  }
}

/** DELETE /api/shares `{ slug }`: revoke a link without putting the slug in the request path. */
export async function revokeShareRequest(deps: ShareDeps, request: Request): Promise<Response> {
  const read = await readTextWithLimit(request, MAX_SHARE_BODY_BYTES);
  if (!read.ok) {
    return error(read.reason === 'too-large' ? 'too-large' : 'invalid-body', read.reason === 'too-large' ? 413 : 400);
  }

  const ownerId = await deps.getUserId();
  if (!ownerId) return error('unauthorized', 401);
  if (!isTrustedOrigin(request)) return error('forbidden-origin', 403);
  if (!isJsonContentType(request)) return error('unsupported-media-type', 415);
  if (request.headers.get(SHARE_USER_HEADER) !== ownerId) return error('user-mismatch', 403);
  const store = deps.getStore();
  if (!store) return error('sharing-unavailable', 503);

  let body: unknown;
  try {
    body = JSON.parse(read.text);
  } catch {
    return error('invalid-json', 400);
  }
  const slug = body && typeof body === 'object' ? (body as { slug?: unknown }).slug : undefined;
  if (typeof slug !== 'string' || !isShareSlug(slug)) return error('not-found', 404);
  try {
    if (!(await store.revoke(ownerId, slug))) return error('not-found', 404);
    return new Response(null, { status: 204, headers: NO_STORE });
  } catch (err) {
    return storeErrorResponse('share.revoke', err);
  }
}

/** DELETE /api/shares/[slug]: legacy revoke route. 404 when the caller has no active link with this slug. */
export async function revokeShare(deps: ShareDeps, slug: string, request?: Request): Promise<Response> {
  const ownerId = await deps.getUserId();
  if (!ownerId) return error('unauthorized', 401);
  if (request) {
    if (!isTrustedOrigin(request)) return error('forbidden-origin', 403);
    if (request.headers.get(SHARE_USER_HEADER) !== ownerId) return error('user-mismatch', 403);
  }
  const store = deps.getStore();
  if (!store) return error('sharing-unavailable', 503);
  if (!isShareSlug(slug)) return error('not-found', 404);
  try {
    if (!(await store.revoke(ownerId, slug))) return error('not-found', 404);
    return new Response(null, { status: 204, headers: NO_STORE });
  } catch (err) {
    return storeErrorResponse('share.revoke', err);
  }
}
