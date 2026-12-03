import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createAuthServer,
  NEON_AUTH_SESSION_COOKIE_NAME,
  NEON_AUTH_SESSION_DATA_COOKIE_NAME,
} from '@neon/auth/server';
import { AUTH_ENV_ERROR, isAuthConfigured, readAuthEnv } from '../../lib/auth/env';
import { getAuth } from '../../lib/auth/server';
import { signedInAfterEmailVerification } from '../../lib/auth/verification';
import { asAuthError, authErrorMessage, INVALID_CREDENTIALS_MESSAGE, isSixDigitCode, isUnverifiedEmail } from '../../lib/auth/messages';
import { AUTH_PAGES, GUEST_ROUTES, publicRoutes } from '../../lib/auth/public-routes';
import { sessionUser } from '../../lib/auth/session-user';
import { createShare, listShares, revokeShare } from '../../lib/share/handlers';
import { createMemoryShareStore } from '../../lib/share/memory-store';
import { deleteRecord, listRecords, putRecord } from '../../lib/sync/handlers';
import { createMemorySyncStore } from '../../lib/sync/memory-store';
import { AUTHORITATIVE_SESSION_OPTIONS, getSessionUserId, lookupSessionUserId } from '../../lib/sync/session';
import { SYNC_USER_HEADER } from '../../lib/sync/types';
import { tournamentData } from './helpers/sync';

const GUEST_PAGES = ['/', '/history', '/players', '/stats', '/tournament'];

describe('auth helpers', () => {
  test('public routes keep every guest page and the auth screens open', () => {
    for (const route of GUEST_PAGES) {
      expect(publicRoutes).toContain(route);
    }
    for (const route of GUEST_ROUTES) {
      expect(publicRoutes).toContain(route);
    }
    for (const route of AUTH_PAGES) {
      expect(publicRoutes).toContain(route);
    }
    // WCP bm-9: public read-only share pages
    expect(publicRoutes).toContain('/t');
    expect(publicRoutes).not.toContain('/account');
    expect(publicRoutes).not.toContain('/auth');
  });

  test('proxy only matches the account page and skips auth when env is missing', () => {
    const proxy = readFileSync('proxy.ts', 'utf8');
    expect(proxy).toContain("matcher: ['/account', '/account/:path*']");
    expect(proxy).toMatch(/if \(!isAuthConfigured\(process\.env\)\)[\s\S]*return getAuth\(\)/);
    expect(isAuthConfigured({})).toBe(false);
    expect(isAuthConfigured({ NEON_AUTH_BASE_URL: 'https://auth.example' })).toBe(false);
    expect(
      isAuthConfigured({ NEON_AUTH_BASE_URL: 'https://auth.example', NEON_AUTH_COOKIE_SECRET: 'secret' })
    ).toBe(true);
  });

  test('auth forms post to their own page', () => {
    const forms = [
      ['components/auth/SignInForm.tsx', 'action="/auth/sign-in"'],
      ['components/auth/SignUpForm.tsx', 'action="/auth/sign-up"'],
      ['components/auth/VerifyEmailForm.tsx', 'action="/auth/verify-email"'],
      ['components/auth/ForgotPasswordForm.tsx', 'action="/auth/forgot-password"'],
      ['components/auth/ResetPasswordForm.tsx', 'action="/auth/reset-password"'],
    ];
    for (const [file, action] of forms) {
      const text = readFileSync(file, 'utf8');
      expect(text).toContain('method="post"');
      expect(text).toContain(action);
    }
  });

  test('email verification token means a session was created', () => {
    expect(signedInAfterEmailVerification({ status: true, token: 'session-token', user: { email: 'a@example.com' } })).toBe(
      true
    );
    expect(signedInAfterEmailVerification({ status: true, token: null, user: { email: 'a@example.com' } })).toBe(false);
    expect(signedInAfterEmailVerification({ session: { user: { email: 'a@example.com' } } })).toBe(true);
    expect(signedInAfterEmailVerification(null)).toBe(false);
  });

  test('six-digit codes are digits only', () => {
    expect(isSixDigitCode('123456')).toBe(true);
    expect(isSixDigitCode('12345')).toBe(false);
    expect(isSixDigitCode('1234567')).toBe(false);
    expect(isSixDigitCode('12345a')).toBe(false);
  });

  test('wrong password maps to invalid credentials', () => {
    expect(authErrorMessage({ code: 'INVALID_EMAIL_OR_PASSWORD', message: 'nope' }, 'fallback')).toBe(
      INVALID_CREDENTIALS_MESSAGE
    );
    expect(authErrorMessage({ code: 'INVALID_PASSWORD' }, 'fallback')).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(authErrorMessage({ message: 'Invalid credentials' }, 'fallback')).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(authErrorMessage({ status: 401, message: 'Unauthorized' }, 'fallback')).toBe('Unauthorized');
    expect(
      authErrorMessage({ status: 401, message: 'Unauthorized' }, 'fallback', { invalidOnUnauthorized: true })
    ).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(authErrorMessage({ code: 'EMAIL_NOT_VERIFIED', message: 'Email not verified' }, 'fallback')).toBe(
      'Email not verified'
    );
    expect(
      authErrorMessage(
        { code: 'email_not_confirmed', status: 401, message: 'Email verification required' },
        'fallback',
        { invalidOnUnauthorized: true }
      )
    ).toBe('Email verification required');
    expect(authErrorMessage({ code: 'invalid_credentials', message: 'Invalid email or password' }, 'fallback')).toBe(
      INVALID_CREDENTIALS_MESSAGE
    );
    const thrown = asAuthError({
      message: 'Invalid email or password',
      code: 'invalid_credentials',
      status: 401,
      error: { code: 'INVALID_EMAIL_OR_PASSWORD', status: 401, message: 'Invalid email or password' },
    });
    expect(isUnverifiedEmail(thrown)).toBe(false);
    expect(authErrorMessage(thrown, 'fallback', { invalidOnUnauthorized: true })).toBe(INVALID_CREDENTIALS_MESSAGE);
    expect(authErrorMessage(null, 'fallback')).toBe('fallback');
  });

  test('missing auth env names the variables', () => {
    expect(() => readAuthEnv({})).toThrow(AUTH_ENV_ERROR);
    expect(readAuthEnv({ NEON_AUTH_BASE_URL: 'https://auth.example', NEON_AUTH_COOKIE_SECRET: 'x' })).toEqual({
      baseUrl: 'https://auth.example',
      cookieSecret: 'x',
    });
  });

  test('session user accepts the shapes Neon returns', () => {
    expect(sessionUser(null)).toBeNull();
    expect(sessionUser({ user: { email: 'a@example.com', emailVerified: true } })).toEqual({
      email: 'a@example.com',
      emailVerified: true,
    });
    expect(sessionUser({ session: { user: { email: 'b@example.com', emailVerified: false } } })).toEqual({
      email: 'b@example.com',
      emailVerified: false,
    });
    expect(sessionUser({ email: 'c@example.com' })).toEqual({
      email: 'c@example.com',
      emailVerified: false,
    });
  });

  test('.env.example lists names only', () => {
    const text = readFileSync('.env.example', 'utf8');
    expect(text).not.toContain('=');
    for (const name of ['DATABASE_URL', 'NEON_AUTH_BASE_URL', 'NEON_AUTH_COOKIE_SECRET', 'RESEND_API_KEY']) {
      expect(text).toContain(name);
    }
  });
});

function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${body}`).digest('base64url');
  return `${header}.${body}.${sig}`;
}

describe('authoritative session lookup', () => {
  test('passes disableCookieCache query option and handles error or null payloads', async () => {
    const seen: unknown[] = [];
    const uid = await lookupSessionUserId({
      async getSession(options) {
        seen.push(options);
        return { data: { user: { id: 'user-1' }, session: { userId: 'user-1' } }, error: null };
      },
    });
    expect(uid).toBe('user-1');
    expect(seen).toEqual([AUTHORITATIVE_SESSION_OPTIONS]);
    expect(String(AUTHORITATIVE_SESSION_OPTIONS.query.disableCookieCache)).toBe('true');

    expect(
      await lookupSessionUserId({
        async getSession() {
          return { data: { user: { id: 'user-1' } }, error: { message: 'expired' } };
        },
      })
    ).toBeNull();
    expect(
      await lookupSessionUserId({
        async getSession() {
          return { data: null, error: null };
        },
      })
    ).toBeNull();
  });

  test('bypasses cached session cookie in @neon/auth server so revoked sessions get 401 immediately', async () => {
    const secret = 'test-cookie-secret-with-at-least-32-characters!';
    const now = Date.now();
    const cachedCookie = signHs256Jwt(
      {
        session: {
          id: 'sess-1',
          userId: 'user-revoked',
          createdAt: new Date(now - 60_000).toISOString(),
          updatedAt: new Date(now - 60_000).toISOString(),
          expiresAt: new Date(now + 300_000).toISOString(),
        },
        user: {
          id: 'user-revoked',
          email: 'user@example.com',
          name: 'User',
          emailVerified: true,
          createdAt: new Date(now - 60_000).toISOString(),
          updatedAt: new Date(now - 60_000).toISOString(),
        },
        iat: Math.floor(now / 1000),
        exp: Math.floor((now + 300_000) / 1000),
        sub: 'user-revoked',
      },
      secret
    );

    const authServer = createAuthServer({
      baseUrl: 'https://auth.example.test',
      cookieSecret: secret,
      logLevel: 'silent',
      context: () => ({
        getCookies: () =>
          `${NEON_AUTH_SESSION_COOKIE_NAME}=tok-revoked; ${NEON_AUTH_SESSION_DATA_COOKIE_NAME}=${cachedCookie}`,
        setCookie: () => {},
        getHeader: () => null,
        getOrigin: () => 'http://localhost',
        getFramework: () => 'nextjs',
      }),
    });

    const upstreamCalls: string[] = [];
    let upstreamSession: Record<string, unknown> | null = null;
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      upstreamCalls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url);
      return Response.json(upstreamSession);
    }) as typeof fetch;

    try {
      // Confirm default getSession() serves the cached cookie without calling upstream
      const cached = await authServer.getSession();
      expect((cached.data as { user?: { id?: string } } | null)?.user?.id).toBe('user-revoked');
      expect(upstreamCalls).toHaveLength(0);

      // Authoritative lookup bypasses cookie cache and queries upstream with disableCookieCache=true
      const revokedUserId = await lookupSessionUserId(authServer);
      expect(revokedUserId).toBeNull();
      expect(upstreamCalls).toEqual(['https://auth.example.test/get-session?disableCookieCache=true']);

      // Sync read, sync write, and share creation immediately return 401 when revoked upstream
      const syncStore = createMemorySyncStore();
      const shareStore = createMemoryShareStore(syncStore);
      const syncDeps = { getUserId: () => lookupSessionUserId(authServer), getStore: () => syncStore };
      const shareDeps = { getUserId: () => lookupSessionUserId(authServer), getStore: () => shareStore };

      const listRes = await listRecords(
        syncDeps,
        'tournaments',
        new Request('http://localhost/api/sync/tournaments', { headers: { [SYNC_USER_HEADER]: 'user-revoked' } })
      );
      expect(listRes.status).toBe(401);

      const putRes = await putRecord(
        syncDeps,
        'tournaments',
        't1',
        new Request('http://localhost/api/sync/tournaments/t1', {
          method: 'PUT',
          headers: { [SYNC_USER_HEADER]: 'user-revoked', 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: tournamentData('t1'), base: null }),
        })
      );
      expect(putRes.status).toBe(401);

      const shareRes = await createShare(
        shareDeps,
        new Request('http://localhost/api/shares', {
          method: 'POST',
          headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
          body: JSON.stringify({ tournamentId: 't1' }),
        })
      );
      expect(shareRes.status).toBe(401);

      // When upstream confirms an active session, authoritative lookup returns the user id
      upstreamSession = { user: { id: 'user-active' }, session: { userId: 'user-active' } };
      expect(await lookupSessionUserId(authServer)).toBe('user-active');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('sync and share server dependencies both wire getSessionUserId', () => {
    expect(readFileSync('lib/sync/server-deps.ts', 'utf8')).toContain('getUserId: getSessionUserId');
    expect(readFileSync('lib/share/server.ts', 'utf8')).toContain('getUserId: getSessionUserId');
  });

  test('returns null and yields 401 JSON when auth client initialization throws (e.g. short cookie secret)', async () => {
    const originalBaseUrl = process.env.NEON_AUTH_BASE_URL;
    const originalSecret = process.env.NEON_AUTH_COOKIE_SECRET;
    const originalError = console.error;
    const logged: unknown[][] = [];
    console.error = (...args: unknown[]) => {
      logged.push(args);
    };

    try {
      // Unconfigured env skips client initialization altogether
      let invoked = false;
      expect(
        await getSessionUserId(() => {
          invoked = true;
          throw new Error('should not initialize');
        }, {})
      ).toBeNull();
      expect(invoked).toBe(false);

      // Throwing factory passed to lookupSessionUserId / getSessionUserId returns null instead of throwing
      const configuredEnv = {
        NEON_AUTH_BASE_URL: 'https://auth.example.test',
        NEON_AUTH_COOKIE_SECRET: 'too-short',
      };
      expect(
        await lookupSessionUserId(() => {
          throw new Error('init failure');
        })
      ).toBeNull();
      expect(
        await getSessionUserId(
          () =>
            createAuthServer({
              baseUrl: 'https://auth.example.test',
              cookieSecret: 'too-short',
              context: () => ({
                getCookies: () => '',
                setCookie: () => {},
                getHeader: () => null,
                getOrigin: () => 'http://localhost',
                getFramework: () => 'nextjs',
              }),
            }),
          configuredEnv
        )
      ).toBeNull();

      // Valid client factory inside getSessionUserId preserves the cache-bypass lookup options
      const seenOptions: unknown[] = [];
      expect(
        await getSessionUserId(
          () => ({
            async getSession(options) {
              seenOptions.push(options);
              return { data: { user: { id: 'u-factory' } }, error: null };
            },
          }),
          configuredEnv
        )
      ).toBe('u-factory');
      expect(seenOptions).toEqual([AUTHORITATIVE_SESSION_OPTIONS]);

      // Real getSessionUserId() with a <32-character cookie secret catches getAuth()'s throw and returns null
      process.env.NEON_AUTH_BASE_URL = 'https://auth.example.test';
      process.env.NEON_AUTH_COOKIE_SECRET = 'short-secret-under-32-chars';
      expect(() => getAuth()).toThrow(/32 characters/);
      expect(await getSessionUserId()).toBeNull();

      // Sync and share handlers wired to getSessionUserId return 401 JSON instead of throwing
      const syncStore = createMemorySyncStore();
      const shareStore = createMemoryShareStore(syncStore);
      const syncDeps = { getUserId: getSessionUserId, getStore: () => syncStore };
      const shareDeps = { getUserId: getSessionUserId, getStore: () => shareStore };

      const listRes = await listRecords(
        syncDeps,
        'tournaments',
        new Request('http://localhost/api/sync/tournaments', { headers: { [SYNC_USER_HEADER]: 'u1' } })
      );
      expect(listRes.status).toBe(401);
      expect(await listRes.json()).toEqual({ error: 'unauthorized' });

      const putRes = await putRecord(
        syncDeps,
        'tournaments',
        't1',
        new Request('http://localhost/api/sync/tournaments/t1', {
          method: 'PUT',
          headers: { [SYNC_USER_HEADER]: 'u1', 'Content-Type': 'application/json' },
          body: JSON.stringify({ data: tournamentData('t1'), base: null }),
        })
      );
      expect(putRes.status).toBe(401);
      expect(await putRes.json()).toEqual({ error: 'unauthorized' });

      const delRes = await deleteRecord(
        syncDeps,
        'tournaments',
        't1',
        new Request('http://localhost/api/sync/tournaments/t1', {
          method: 'DELETE',
          headers: { [SYNC_USER_HEADER]: 'u1' },
        })
      );
      expect(delRes.status).toBe(401);
      expect(await delRes.json()).toEqual({ error: 'unauthorized' });

      const listSharesRes = await listShares(shareDeps, new Request('http://localhost/api/shares?tournamentId=t1'));
      expect(listSharesRes.status).toBe(401);
      expect(await listSharesRes.json()).toEqual({ error: 'unauthorized' });

      const createShareRes = await createShare(
        shareDeps,
        new Request('http://localhost/api/shares', {
          method: 'POST',
          headers: { Origin: 'http://localhost', 'Content-Type': 'application/json' },
          body: JSON.stringify({ tournamentId: 't1' }),
        })
      );
      expect(createShareRes.status).toBe(401);
      expect(await createShareRes.json()).toEqual({ error: 'unauthorized' });

      const revokeShareRes = await revokeShare(shareDeps, 'AbCdEfGhIjKlMnOpQrStUv');
      expect(revokeShareRes.status).toBe(401);
      expect(await revokeShareRes.json()).toEqual({ error: 'unauthorized' });

      expect(logged.length).toBeGreaterThan(0);
    } finally {
      console.error = originalError;
      if (originalBaseUrl === undefined) delete process.env.NEON_AUTH_BASE_URL;
      else process.env.NEON_AUTH_BASE_URL = originalBaseUrl;
      if (originalSecret === undefined) delete process.env.NEON_AUTH_COOKIE_SECRET;
      else process.env.NEON_AUTH_COOKIE_SECRET = originalSecret;
    }
  });
});
