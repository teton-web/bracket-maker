import { createShareSlug, isShareSlug } from '@/lib/share/slug';
import type { ShareStore } from '@/lib/share/store';
import { SYNC_ID_PATTERN } from '@/lib/sync/types';

/**
 * /api/shares (BM-9): the owner creates, lists and revokes read-only links to one of
 * their synced tournaments. Same rules as the sync API: 401 without a session first,
 * 404 for anything the caller doesn't own (no existence leak), 503 without a database.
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

async function open(deps: ShareDeps): Promise<{ ownerId: string; store: ShareStore } | Response> {
  const ownerId = await deps.getUserId();
  if (!ownerId) return error('unauthorized', 401);
  const store = deps.getStore();
  if (!store) return error('sharing-unavailable', 503);
  return { ownerId, store };
}

/** GET /api/shares?tournamentId=... : active links for one of the caller's tournaments. */
export async function listShares(deps: ShareDeps, request: Request): Promise<Response> {
  const ctx = await open(deps);
  if (ctx instanceof Response) return ctx;
  const tournamentId = new URL(request.url).searchParams.get('tournamentId') ?? '';
  if (!SYNC_ID_PATTERN.test(tournamentId)) return error('not-found', 404);
  if (!(await ctx.store.ownsTournament(ctx.ownerId, tournamentId))) return error('not-found', 404);
  return json({ shares: await ctx.store.listActive(ctx.ownerId, tournamentId) });
}

/** POST /api/shares `{ tournamentId }`: a new link. The tournament must be synced to the caller's account. */
export async function createShare(deps: ShareDeps, request: Request): Promise<Response> {
  const ctx = await open(deps);
  if (ctx instanceof Response) return ctx;
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return error('invalid-json', 400);
  }
  const tournamentId = body && typeof body === 'object' ? (body as { tournamentId?: unknown }).tournamentId : undefined;
  if (typeof tournamentId !== 'string' || !SYNC_ID_PATTERN.test(tournamentId)) return error('invalid-tournament-id', 400);
  if (!(await ctx.store.ownsTournament(ctx.ownerId, tournamentId))) return error('not-found', 404);
  const share = await ctx.store.create(ctx.ownerId, tournamentId, (deps.newSlug ?? createShareSlug)());
  return json({ share }, 201);
}

/** DELETE /api/shares/[slug]: revoke. 404 when the caller has no active link with this slug. */
export async function revokeShare(deps: ShareDeps, slug: string): Promise<Response> {
  const ctx = await open(deps);
  if (ctx instanceof Response) return ctx;
  if (!isShareSlug(slug)) return error('not-found', 404);
  if (!(await ctx.store.revoke(ctx.ownerId, slug))) return error('not-found', 404);
  return new Response(null, { status: 204, headers: NO_STORE });
}
