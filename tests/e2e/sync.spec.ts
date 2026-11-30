import { expect, test, type Page } from '@playwright/test';
import { createTournament, resetApp, STORAGE_KEYS } from '../fixtures/test-utils';
import { E2E_USER as USER, mockSession, mockSyncApi } from '../fixtures/auth-mocks';

// WCP bm-8: cloud sync. Guests are unchanged and never call the sync API; the real API
// answers 401 without a session. The signed-in UI (import prompt, sync status) is driven
// with a mocked Neon Auth session and a mocked sync API: no real account is created and
// no email is sent. The real signed-in round trip to Postgres is covered by the unit
// tests against the same handlers (tests/unit/sync-*.test.ts), not here.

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

/** Make this page's localStorage refuse writes of saved data, as when it is over its quota. */
async function setStorageFull(page: Page, full: boolean) {
  await page.evaluate(
    ({ keys, full }) => {
      const w = window as unknown as { realSetItem?: Storage['setItem'] };
      w.realSetItem ??= Storage.prototype.setItem;
      const realSetItem = w.realSetItem;
      Storage.prototype.setItem = full
        ? function (this: Storage, key: string, value: string) {
            if (key === keys.TOURNAMENTS || key === keys.PLAYER_LISTS) {
              throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
            }
            return realSetItem.call(this, key, value);
          }
        : realSetItem;
    },
    { keys: STORAGE_KEYS, full }
  );
}

test.describe('Sync API without a session', () => {
  test('answers 401 on every method', async ({ request }) => {
    for (const path of ['/api/sync/tournaments', '/api/sync/player-lists', '/api/sync/unknown']) {
      const list = await request.get(path);
      expect(list.status()).toBe(401);
      expect(await list.json()).toEqual({ error: 'unauthorized' });
    }
    expect((await request.get('/api/sync/tournaments/some-id')).status()).toBe(401);
    expect((await request.put('/api/sync/tournaments/some-id', { data: { data: {}, base: null } })).status()).toBe(401);
    expect((await request.delete('/api/sync/player-lists/some-id')).status()).toBe(401);
  });
});

test.describe('Two tabs', () => {
  test('a tab picks up tournaments another tab saved instead of writing over them (Codex BM-8 review)', async ({ page, context }) => {
    await resetApp(page);
    const other = await context.newPage();
    await other.goto('/');
    await createTournament(page, { name: 'From Tab One', format: 'Single Elimination', players: ['Ann', 'Bob', 'Cid', 'Dee'] });
    // The other tab sees it without reloading...
    await expect(other.getByRole('heading', { name: 'From Tab One' })).toBeVisible();
    // ...so a tournament saved there keeps both
    await createTournament(other, { name: 'From Tab Two', format: 'Single Elimination', players: ['Eve', 'Fay', 'Gus', 'Hal'] });
    const names = await page.evaluate(
      (key) => (JSON.parse(localStorage.getItem(key) ?? '[]') as { name: string }[]).map((t) => t.name).sort(),
      STORAGE_KEYS.TOURNAMENTS
    );
    expect(names).toEqual(['From Tab One', 'From Tab Two']);
    await other.close();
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
    // Shown after the first sync pass, which can wait on a dev-server compile under load
    await expect(prompt).toBeVisible({ timeout: 15_000 });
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

  test('a tournament created while signed in still uploads after a reload (Codex BM-8 review)', async ({ page }) => {
    // The sync API is unreachable when the tournament is made, so it can't upload yet
    await page.route('**/api/sync/**', (route) => route.abort());
    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', /offline|error/);
    const id = await createTournament(page, { name: 'Made Offline', format: 'Single Elimination', players: ['Ann', 'Bob', 'Cid', 'Dee'] });
    await page.unroute('**/api/sync/**');

    // After a reload it is uploaded without asking; only the older guest data is offered for import
    const api = await mockSyncApi(page);
    await page.reload();
    await expect.poll(() => api.records.has(`tournaments/${id}`)).toBe(true);
    const prompt = page.getByTestId('import-prompt');
    await expect(prompt).toContainText('1 tournament and 1 player list');
    await prompt.getByRole('button', { name: 'Keep on this device' }).click();
    expect(api.records.has('tournaments/guest-tournament-1')).toBe(false);
  });

  test('deleting a synced tournament deletes it from the account', async ({ page }) => {
    const api = await mockSyncApi(page);
    await page.reload();
    await page.getByTestId('import-prompt').getByRole('button', { name: 'Keep on this device' }).click();
    const id = await createTournament(page, { name: 'Short Lived', format: 'Single Elimination', players: ['Ann', 'Bob', 'Cid', 'Dee'] });
    await expect.poll(() => api.records.has(`tournaments/${id}`)).toBe(true);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    await page.getByRole('button', { name: 'Delete Tournament' }).first().click();
    await page.getByRole('button', { name: 'Delete Tournament' }).last().click();
    await page.waitForURL('/');
    await expect.poll(() => api.records.has(`tournaments/${id}`)).toBe(false);
    expect(api.writes).toContain(`delete tournaments/${id}`);
  });

  test('editing a player list starts from the copy sync downloaded while it was open (Codex PR #7 review)', async ({ page }) => {
    const api = await mockSyncApi(page);
    await page.reload();
    await page.getByTestId('import-prompt').getByRole('button', { name: 'Import to my account' }).click();
    const key = 'player-lists/guest-list-1';
    await expect.poll(() => api.records.get(key)?.version).toBe(1);

    await page.goto('/players');
    await page.getByRole('button', { name: /Friday regulars/ }).click();
    await expect(page.getByRole('heading', { name: 'View List' })).toBeVisible();

    // Another device renames the list and adds a player; this tab's next pass downloads it
    const record = api.records.get(key)!;
    const updatedAt = new Date().toISOString();
    const players = [{ name: 'Ann' }, { name: 'Bob' }, { name: 'Cid' }];
    const data = { ...(record.data as Record<string, unknown>), name: 'Friday league', players, updatedAt };
    api.records.set(key, { ...record, name: 'Friday league', data, version: 2, updatedAt });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(page.getByRole('button', { name: /Friday league/ })).toContainText('3 players');

    await page.getByRole('button', { name: 'Edit' }).click();
    await expect(page.getByLabel('List Name')).toHaveValue('Friday league');
    await expect(page.getByTestId('player-name')).toHaveText(['Ann', 'Bob', 'Cid']);
    await page.getByRole('button', { name: 'Update List' }).click();
    await expect.poll(() => api.records.get(key)?.version).toBe(3);
    expect(api.records.get(key)?.data).toMatchObject({ name: 'Friday league', players });
  });

  test('a player list another tab downloaded shows here, and editing starts from it (Codex PR #7 second review)', async ({
    page,
    context,
  }) => {
    // Both tabs talk to the same (mocked) account
    const api = await mockSyncApi(context);
    await page.reload();
    await page.getByTestId('import-prompt').getByRole('button', { name: 'Import to my account' }).click();
    const key = 'player-lists/guest-list-1';
    await expect.poll(() => api.records.get(key)?.version).toBe(1);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    const other = await context.newPage();
    await mockSession(other);
    const otherDownloads: string[] = [];
    other.on('request', (request) => {
      if (request.method() === 'GET' && new URL(request.url()).pathname.startsWith('/api/sync/player-lists/')) {
        otherDownloads.push(request.url());
      }
    });
    await other.goto('/players');
    await expect(syncStatus(other)).toHaveAttribute('data-status', 'synced');
    await other.getByRole('button', { name: /Friday regulars/ }).click();
    await expect(other.getByRole('heading', { name: 'View List' })).toBeVisible();

    // Another device renames the list and adds a player; the first tab's pass downloads it
    const record = api.records.get(key)!;
    const updatedAt = new Date().toISOString();
    const players = [{ name: 'Ann' }, { name: 'Bob' }, { name: 'Cid' }];
    const data = { ...(record.data as Record<string, unknown>), name: 'Friday league', players, updatedAt };
    api.records.set(key, { ...record, name: 'Friday league', data, version: 2, updatedAt });
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect
      .poll(() => page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? '[]')[0]?.name, STORAGE_KEYS.PLAYER_LISTS))
      .toBe('Friday league');

    // The second tab shows it, though its own passes have nothing left to download
    await expect(other.getByRole('button', { name: /Friday league/ })).toContainText('3 players');
    expect(otherDownloads).toEqual([]);
    await other.getByRole('button', { name: 'Edit' }).click();
    await expect(other.getByLabel('List Name')).toHaveValue('Friday league');
    await expect(other.getByTestId('player-name')).toHaveText(['Ann', 'Bob', 'Cid']);
    await other.getByRole('button', { name: 'Update List' }).click();
    await expect.poll(() => api.records.get(key)?.version).toBe(3);
    expect(api.records.get(key)?.data).toMatchObject({ name: 'Friday league', players });
    await other.close();
  });

  test('downloads this browser cannot store (storage full) are retried, not reported synced (Codex PR #7 third review)', async ({
    page,
  }) => {
    const api = await mockSyncApi(page);
    await page.reload();
    await page.getByTestId('import-prompt').getByRole('button', { name: 'Import to my account' }).click();
    const keys = { tournament: 'tournaments/guest-tournament-1', list: 'player-lists/guest-list-1' };
    await expect.poll(() => [api.records.get(keys.tournament)?.version, api.records.get(keys.list)?.version]).toEqual([1, 1]);
    await page.goto('/tournament/guest-tournament-1');
    const title = page.getByRole('heading', { level: 1 });
    await expect(title).toHaveText('Guest Cup');
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    const storedNames = () =>
      page.evaluate(
        (k) => [k.TOURNAMENTS, k.PLAYER_LISTS].map((key) => JSON.parse(localStorage.getItem(key) ?? '[]')[0]?.name),
        STORAGE_KEYS
      );
    const trackedVersions = () =>
      page.evaluate((userId) => {
        const { collections } = JSON.parse(localStorage.getItem(`bracket-maker-sync:${userId}`) ?? '{}');
        return [collections.tournaments.tracked['guest-tournament-1']?.version, collections['player-lists'].tracked['guest-list-1']?.version];
      }, USER.id);

    // Another device renames both
    for (const [key, name] of [
      [keys.tournament, 'Guest Cup final'],
      [keys.list, 'Friday league'],
    ] as const) {
      const record = api.records.get(key)!;
      const updatedAt = new Date().toISOString();
      api.records.set(key, { ...record, name, data: { ...(record.data as Record<string, unknown>), name }, version: 2, updatedAt });
    }

    // This browser's storage is full: the pass can't save either download and says so
    await setStorageFull(page, true);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'error');
    expect(await trackedVersions()).toEqual([1, 1]);
    expect(await storedNames()).toEqual(['Guest Cup', 'Friday regulars']);
    // The page keeps showing what is saved
    await expect(title).toHaveText('Guest Cup');

    // With room again, the next pass downloads both
    await setStorageFull(page, false);
    await page.evaluate(() => window.dispatchEvent(new Event('online')));
    await expect.poll(storedNames).toEqual(['Guest Cup final', 'Friday league']);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    expect(await trackedVersions()).toEqual([2, 2]);
    await expect(title).toHaveText('Guest Cup final');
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
