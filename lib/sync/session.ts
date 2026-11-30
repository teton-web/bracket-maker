import { isAuthConfigured } from '@/lib/auth/env';
import { getAuth } from '@/lib/auth/server';
import { sessionUserId } from '@/lib/auth/session-user';

/**
 * The signed-in Neon Auth user id for this request, or null. Without auth env there is
 * no session, and the Neon client is never created (same rule as proxy.ts).
 */
export async function getSessionUserId(): Promise<string | null> {
  if (!isAuthConfigured(process.env)) return null;
  try {
    const { data } = await getAuth().getSession();
    return sessionUserId(data);
  } catch (error) {
    console.error('Session lookup failed:', error instanceof Error ? error.message : 'unknown error');
    return null;
  }
}
