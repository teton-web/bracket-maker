import { expect, test, type Page, type Route } from '@playwright/test';
import { createTournament, resetApp, STORAGE_KEYS } from '../fixtures/test-utils';

// WCP bm-8: cloud sync. Guests are unchanged and never call the sync API; the real API
// answers 401 without a session. The signed-in UI (import prompt, sync status) is driven
// with a mocked Neon Auth session and a mocked sync API: no real account is created and
// no email is sent. The real signed-in round trip to Postgres is covered by the unit
// tests against the same handlers (tests/unit/sync-*.test.ts), not here.

const USER = { id: 'e2e-user-1', email: 'player@example.test' };

interface FakeRecord {
  id: string;
  name: string;
  data: unknown;
  version: number;
  updatedAt: string;
  createdAt: string;
}

/** Signed-in session for the browser's Neon Auth client. */
async function mockSession(page: Page) {
  await page.route('**/api/auth/get-session**', (route) =>
    route.fulfill({
      json: {
        session: {
          id: 'e2e-session',
          userId: USER.id,
          token: 'e2e-token',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
        user: {
          id: USER.id,
          email: USER.email,
          emailVerified: true,
          name: 'E2E Player',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      },
    })
  );
}

/** A minimal sync API in the test: the same responses as app/api/sync for one user. */
async function mockSyncApi(page: Page, options: { status?: number } = {}) {
  const records = new Map<string, FakeRecord>();
  const writes: string[] = [];
  await page.route('**/api/sync/**', async (route: Route) => {
    if (options.status) return route.fulfill({ status: options.status, json: { error: 'mocked' } });
    const request = route.request();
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
      const body = request.postDataJSON() as { data: { name: string }; baseVersion: number | null };
      const existing = records.get(key);
      if (existing && existing.version !== body.baseVersion) {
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

/** Guest data saved in this browser before signing in. */
async function seedGuestData(page: Page) {
  await page.evaluate((keys) => {
    localStorage.setItem(
      keys.TOURNAMENTS,
      JSON.stringify([
        {
          id: 'guest-tournament-1',
          name: 'Guest Cup',
          format: 'single-elimination',
          status: 'draft',
          players: [
            { id: 'p1', name: 'Ann', seed: 1 },
            { id: 'p2', name: 'Bob', seed: 2 },
          ],
          matches: [],
          createdAt: '2026-11-01T12:00:00.000Z',
          completedAt: null,
        },
      ])
    );
    localStorage.setItem(
      keys.PLAYER_LISTS,
      JSON.stringify([
        {
          id: 'guest-list-1',
          name: 'Friday regulars',
          players: [{ name: 'Ann' }, { name: 'Bob' }],
          createdAt: '2026-11-01T12:00:00.000Z',
          updatedAt: '2026-11-01T12:00:00.000Z',
        },
      ])
    );
  }, STORAGE_KEYS);
}

const syncStatus = (page: Page) => page.locator('header').getByTestId('sync-status').first();

test.describe('Sync API without a session', () => {
  test('answers 401 on every method', async ({ request }) => {
    for (const path of ['/api/sync/tournaments', '/api/sync/player-lists', '/api/sync/unknown']) {
      const list = await request.get(path);
      expect(list.status()).toBe(401);
      expect(await list.json()).toEqual({ error: 'unauthorized' });
    }
    expect((await request.get('/api/sync/tournaments/some-id')).status()).toBe(401);
    expect((await request.put('/api/sync/tournaments/some-id', { data: { data: {}, baseVersion: null } })).status()).toBe(401);
    expect((await request.delete('/api/sync/player-lists/some-id')).status()).toBe(401);
  });
});

test.describe('Guests', () => {
  test('see no sync UI and never call the sync API', async ({ page }) => {
    const syncRequests: string[] = [];
    page.on('request', (request) => {
      if (new URL(request.url()).pathname.startsWith('/api/sync')) syncRequests.push(request.url());
    });
    await resetApp(page);
    await createTournament(page, { name: 'Guest Night', format: 'Single Elimination', players: ['Ann', 'Bob', 'Cid', 'Dee'] });
    await page.goto('/players');
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Guest Night' })).toBeVisible();
    await expect(page.getByTestId('sync-status')).toHaveCount(0);
    await expect(page.getByTestId('import-prompt')).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Sign in' }).first()).toBeVisible();
    expect(syncRequests).toEqual([]);
    // Guest data stays in localStorage only
    const stored = await page.evaluate((key) => JSON.parse(localStorage.getItem(key) ?? '[]').length, STORAGE_KEYS.TOURNAMENTS);
    expect(stored).toBe(1);
  });
});

test.describe('Signed in (mocked session)', () => {
  test.beforeEach(async ({ page }) => {
    await resetApp(page);
    await seedGuestData(page);
    await mockSession(page);
  });

  test('offers to import guest data, uploads it, then shows Synced and does not ask again', async ({ page }) => {
    const api = await mockSyncApi(page);
    await page.reload();

    const prompt = page.getByTestId('import-prompt');
    await expect(prompt).toBeVisible();
    await expect(prompt).toContainText('1 tournament and 1 player list');
    await prompt.getByRole('button', { name: 'Import to my account' }).click();
    await expect(prompt).toHaveCount(0);

    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    await expect(syncStatus(page)).toContainText('Synced');
    await expect.poll(() => [...api.records.keys()].sort()).toEqual(['player-lists/guest-list-1', 'tournaments/guest-tournament-1']);

    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    await expect(page.getByTestId('import-prompt')).toHaveCount(0);
  });

  test('Keep on this device is remembered and nothing is uploaded', async ({ page }) => {
    const api = await mockSyncApi(page);
    await page.reload();

    const prompt = page.getByTestId('import-prompt');
    await prompt.getByRole('button', { name: 'Keep on this device' }).click();
    await expect(prompt).toHaveCount(0);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    await expect(page.getByTestId('import-prompt')).toHaveCount(0);
    expect(api.writes).toEqual([]);
    // The guest tournament is still here, local only
    await page.goto('/tournament/guest-tournament-1');
    await expect(page.getByRole('heading', { level: 1, name: 'Guest Cup' })).toBeVisible();
    const choice = await page.evaluate((id) => JSON.parse(localStorage.getItem(`bracket-maker-sync:${id}`) ?? '{}').importChoice, USER.id);
    expect(choice).toBe('declined');
  });

  test('a tournament created while signed in is uploaded without asking', async ({ page }) => {
    const api = await mockSyncApi(page);
    await page.reload();
    await page.getByTestId('import-prompt').getByRole('button', { name: 'Keep on this device' }).click();
    const id = await createTournament(page, { name: 'Synced Night', format: 'Single Elimination', players: ['Ann', 'Bob', 'Cid', 'Dee'] });
    await expect.poll(() => api.records.has(`tournaments/${id}`)).toBe(true);
    expect(api.records.has('tournaments/guest-tournament-1')).toBe(false);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
  });

  test('shows Sync off when the server has no database', async ({ page }) => {
    await mockSyncApi(page, { status: 503 });
    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'unavailable');
    await expect(syncStatus(page)).toContainText('Sync off');
    // Nothing to import into while sync is unavailable
    await expect(page.getByTestId('import-prompt')).toHaveCount(0);
  });

  test('shows Sync error when the server fails', async ({ page }) => {
    await mockSyncApi(page, { status: 500 });
    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'error');
    await expect(syncStatus(page)).toContainText('Sync error');
  });

  test('shows Offline when the browser is offline', async ({ page, context }) => {
    await mockSyncApi(page);
    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    await context.setOffline(true);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'offline');
    await expect(syncStatus(page)).toContainText('Offline');
    await context.setOffline(false);
  });
});
