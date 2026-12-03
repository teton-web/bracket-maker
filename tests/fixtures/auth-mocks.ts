/**
 * Browser-side mocks for the signed-in UI (BM-8, BM-9). They stand in for Neon Auth's
 * get-session and for the sync API, so the e2e suite never creates a real account,
 * sends email, or needs a database.
 */
import type { BrowserContext, Page, Route } from '@playwright/test';

export const E2E_USER = { id: 'e2e-user-1', email: 'player@example.test' };

export interface MockUser {
  id: string;
  email: string;
}

interface FakeRecord {
  id: string;
  name: string;
  data: unknown;
  version: number;
  updatedAt: string;
  createdAt: string;
}

/** Signed-in (or signed-out when `user` is null) session for the browser's Neon Auth client. */
export async function mockSession(page: Page, user: MockUser | null = E2E_USER) {
  await page.unroute('**/api/auth/get-session**');
  await page.route('**/api/auth/get-session**', (route) =>
    route.fulfill({
      json: user
        ? {
            session: {
              id: `e2e-session-${user.id}`,
              userId: user.id,
              token: `e2e-token-${user.id}`,
              expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            user: {
              id: user.id,
              email: user.email,
              emailVerified: true,
              name: 'E2E Player',
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
          }
        : null,
    })
  );
}

/**
 * A minimal sync API in the test: the same responses as app/api/sync for one user. Mock
 * it on the browser context to share one account's records between tabs.
 */
export async function mockSyncApi(
  target: Page | BrowserContext,
  options: { status?: number; userId?: string; records?: Map<string, FakeRecord> } = {}
) {
  const expectedUserId = options.userId ?? E2E_USER.id;
  const records = options.records ?? new Map<string, FakeRecord>();
  const writes: string[] = [];
  await target.unroute('**/api/sync/**');
  await target.route('**/api/sync/**', async (route: Route) => {
    if (options.status) return route.fulfill({ status: options.status, json: { error: 'mocked' } });
    const request = route.request();
    // Like the real API: requests must name the signed-in account
    if (request.headers()['x-sync-user'] !== expectedUserId) {
      return route.fulfill({ status: 403, json: { error: 'user-mismatch' } });
    }
    const [, , , collection, id] = new URL(request.url()).pathname.split('/');
    const key = `${collection}/${id}`;
    if (!id) {
      const list = [...records.entries()]
        .filter(([k]) => k.startsWith(`${collection}/`))
        .map(([, { id, name, version, updatedAt, createdAt }]) => ({ id, name, version, updatedAt, createdAt }));
      return route.fulfill({ json: { records: list } });
    }
    if (request.method() === 'GET') {
      const record = records.get(key);
      return record ? route.fulfill({ json: { record } }) : route.fulfill({ status: 404, json: { error: 'not-found' } });
    }
    if (request.method() === 'PUT') {
      const body = request.postDataJSON() as {
        data: { name: string };
        base: { version: number; createdAt: string } | null;
      };
      const existing = records.get(key);
      if (existing && (existing.version !== body.base?.version || existing.createdAt !== body.base?.createdAt)) {
        return route.fulfill({ status: 409, json: { error: 'version-conflict', record: existing } });
      }
      const now = new Date().toISOString();
      const record = {
        id,
        name: body.data.name,
        data: body.data,
        version: (existing?.version ?? 0) + 1,
        updatedAt: now,
        createdAt: existing?.createdAt ?? now,
      };
      records.set(key, record);
      writes.push(key);
      return route.fulfill({ status: existing ? 200 : 201, json: { record } });
    }
    if (request.method() === 'DELETE') {
      records.delete(key);
      writes.push(`delete ${key}`);
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 405 });
  });
  return { records, writes };
}
