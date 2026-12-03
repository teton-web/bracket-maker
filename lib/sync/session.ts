import { isAuthConfigured } from '@/lib/auth/env';
import { getAuth } from '@/lib/auth/server';
import { sessionUserId } from '@/lib/auth/session-user';

/**
 * Query options passed to Neon Auth's `getSession` to bypass the signed session-data
 * cookie cache and verify session validity with the upstream auth server.
 * `@neon/auth` 0.8.2 checks `query.disableCookieCache === "true"` strictly against
 * the string literal while its client type declares `boolean`; passing `'true'` skips
 * the local cookie cache and serializes to `?disableCookieCache=true` upstream.
 */
export const AUTHORITATIVE_SESSION_OPTIONS = {
  query: { disableCookieCache: 'true' as unknown as boolean },
} as const;

export interface AuthoritativeSessionClient {
  getSession(options?: typeof AUTHORITATIVE_SESSION_OPTIONS): Promise<{ data?: unknown; error?: unknown }>;
}

export type AuthoritativeSessionClientSource =
  | AuthoritativeSessionClient
  | (() => AuthoritativeSessionClient);

export async function lookupSessionUserId(
  clientOrFactory: AuthoritativeSessionClientSource
): Promise<string | null> {
  try {
    const client = typeof clientOrFactory === 'function' ? clientOrFactory() : clientOrFactory;
    const result = await client.getSession(AUTHORITATIVE_SESSION_OPTIONS);
    if (result?.error) return null;
    return sessionUserId(result?.data);
  } catch (error) {
    console.error('Session lookup failed:', error instanceof Error ? error.message : 'unknown error');
    return null;
  }
}

/**
 * The signed-in Neon Auth user id for this request, verified upstream without the
 * cookie cache, or null. Without auth env there is no session, and the Neon client is
 * never created (same rule as proxy.ts).
 */
export async function getSessionUserId(
  getClient: () => AuthoritativeSessionClient = getAuth,
  env: Record<string, string | undefined> = process.env
): Promise<string | null> {
  if (!isAuthConfigured(env)) return null;
  return lookupSessionUserId(getClient);
}
