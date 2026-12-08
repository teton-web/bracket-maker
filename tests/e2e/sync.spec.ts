import { expect, test, type Page } from '@playwright/test';
import { createTournament, playMatch, resetApp, showListView, STORAGE_KEYS } from '../fixtures/test-utils';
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
            if (
              key === keys.TOURNAMENTS ||
              key.startsWith(`${keys.TOURNAMENTS}:`) ||
              key === keys.PLAYER_LISTS ||
              key.startsWith(`${keys.PLAYER_LISTS}:`)
            ) {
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
      .poll(() =>
        page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? '[]')[0]?.name, `${STORAGE_KEYS.PLAYER_LISTS}:${USER.id}`)
      )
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
        ({ keys, userId }) =>
          [keys.TOURNAMENTS, keys.PLAYER_LISTS].map(
            (key) => JSON.parse(localStorage.getItem(`${key}:${userId}`) ?? '[]')[0]?.name
          ),
        { keys: STORAGE_KEYS, userId: USER.id }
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

  test('a guest score edit leaves the owner cloud score intact after sign-in', async ({ page }) => {
    test.slow();
    // Start signed out as a guest before creating the guest tournament
    await mockSession(page, null);
    await resetApp(page);
    const id = await createTournament(page, { name: 'Shared Browser Cup', format: 'Single Elimination', players: ['Ann', 'Bob'] });

    // Owner signs in, imports the tournament, enters score 3-1, and syncs
    await mockSession(page, USER);
    const aliceApi = await mockSyncApi(page, { userId: USER.id });
    await page.reload();
    const prompt = page.getByTestId('import-prompt');
    await expect(prompt).toBeVisible({ timeout: 15_000 });
    await prompt.getByRole('button', { name: 'Import to my account' }).click();
    await expect.poll(() => aliceApi.records.has(`tournaments/${id}`)).toBe(true);

    await showListView(page);
    await playMatch(page, 'Ann', 'Bob', 3, 1);
    const cloudScore = () => {
      const data = aliceApi.records.get(`tournaments/${id}`)?.data as
        | { matches?: { player1Score?: number; player2Score?: number }[] }
        | undefined;
      const m = data?.matches?.[0];
      return m ? [m.player1Score, m.player2Score] : null;
    };
    await expect.poll(cloudScore).toEqual([3, 1]);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    // Owner signs out; guest opens the guest copy and scores 0-5
    await mockSession(page, null);
    await page.reload();
    await expect(page.getByTestId('sync-status')).toHaveCount(0);
    await showListView(page);
    await playMatch(page, 'Bob', 'Ann', 5, 0);

    // Owner signs back in and syncs: cloud score stays 3-1
    await mockSession(page, USER);
    await mockSyncApi(page, { userId: USER.id, records: aliceApi.records });
    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    expect(cloudScore()).toEqual([3, 1]);
  });

  test('switching accounts before a first upload keeps the pending record exclusively with its creator', async ({ page }) => {
    test.slow();
    const USER_B = { id: 'e2e-user-2', email: 'second@example.test' };

    // Account A is signed in while the sync API is unreachable and creates a tournament
    await page.route('**/api/sync/**', (route) => route.abort());
    await page.reload();
    await expect(syncStatus(page)).toHaveAttribute('data-status', /offline|error/);
    const pendingId = await createTournament(page, {
      name: 'Account A Pending',
      format: 'Single Elimination',
      players: ['Ann', 'Bob', 'Cid', 'Dee'],
    });
    await page.unroute('**/api/sync/**');

    // Account B signs in and imports local guest data: Account A's pending tournament stays out of B
    await mockSession(page, USER_B);
    const bobApi = await mockSyncApi(page, { userId: USER_B.id });
    await page.goto('/');
    const prompt = page.getByTestId('import-prompt');
    await expect(prompt).toBeVisible({ timeout: 15_000 });
    await expect(prompt).toContainText('1 tournament and 1 player list');
    await prompt.getByRole('button', { name: 'Import to my account' }).click();
    await expect.poll(() => bobApi.records.has('tournaments/guest-tournament-1')).toBe(true);
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    expect(bobApi.records.has(`tournaments/${pendingId}`)).toBe(false);

    // Account A signs back in: pending tournament uploads exclusively to Account A
    await mockSession(page, USER);
    const aliceApi = await mockSyncApi(page, { userId: USER.id });
    await page.goto('/');
    await expect.poll(() => aliceApi.records.has(`tournaments/${pendingId}`)).toBe(true);
    expect(bobApi.records.has(`tournaments/${pendingId}`)).toBe(false);
  });

  test('switching accounts discards an open new-tournament roster draft and open backup restore modal', async ({
    page,
  }) => {
    test.slow();
    const USER_B = { id: 'e2e-user-2', email: 'second@example.test' };

    // Seed Account A's player list and Account B's existing tournament
    await page.evaluate(
      ({ keys, userA, userB }) => {
        localStorage.setItem(
          `${keys.PLAYER_LISTS}:${userA}`,
          JSON.stringify([
            {
              id: 'alice-roster-1',
              name: 'Alice Private Roster',
              players: [{ name: 'AlicePlayer1' }, { name: 'AlicePlayer2' }],
              createdAt: '2026-11-01T12:00:00.000Z',
              updatedAt: '2026-11-01T12:00:00.000Z',
            },
          ])
        );
        localStorage.setItem(
          `${keys.TOURNAMENTS}:${userB}`,
          JSON.stringify([
            {
              id: 'bob-existing-1',
              name: 'Bob Existing Cup',
              format: 'single-elimination',
              status: 'draft',
              players: [
                { id: 'bp1', name: 'BobP1', seed: 1 },
                { id: 'bp2', name: 'BobP2', seed: 2 },
              ],
              matches: [],
              createdAt: '2026-11-01T12:00:00.000Z',
              completedAt: null,
            },
          ])
        );
        localStorage.setItem(
          `bracket-maker-sync:${userA}`,
          JSON.stringify({
            importChoice: 'declined',
            collections: {
              tournaments: { tracked: {}, changes: {}, localOnly: [], pending: [] },
              'player-lists': { tracked: {}, changes: {}, localOnly: [], pending: [] },
            },
          })
        );
        localStorage.setItem(
          `bracket-maker-sync:${userB}`,
          JSON.stringify({
            importChoice: 'declined',
            collections: {
              tournaments: { tracked: {}, changes: {}, localOnly: [], pending: [] },
              'player-lists': { tracked: {}, changes: {}, localOnly: [], pending: [] },
            },
          })
        );
      },
      { keys: STORAGE_KEYS, userA: USER.id, userB: USER_B.id }
    );

    // 1. Account A opens /tournament/new, loads A's roster draft, and types an unsubmitted player name
    const aliceRecords = new Map();
    const bobRecords = new Map();
    await mockSession(page, USER);
    await mockSyncApi(page, { userId: USER.id, records: aliceRecords });
    await page.goto('/tournament/new');
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');
    await page.getByLabel('Tournament Name').fill('Alice Draft Cup');
    await page.locator('select').filter({ hasText: 'Load saved list...' }).selectOption('alice-roster-1');
    await expect(page.getByText('AlicePlayer1')).toBeVisible();
    await expect(page.getByText('AlicePlayer2')).toBeVisible();
    await page.getByPlaceholder('Enter player name').fill('Alice Unsubmitted');

    // Switch session to Account B while /tournament/new is open (simulating another tab signing in)
    await mockSession(page, USER_B);
    await mockSyncApi(page, { userId: USER_B.id, records: bobRecords });
    const switchedToB1 = page.waitForResponse(
      (res) => res.url().includes('/api/auth/get-session') && res.status() === 200
    );
    await page.evaluate(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'better-auth.message',
          newValue: JSON.stringify({ event: 'session', data: { trigger: 'getSession' }, clientId: 'other-tab-1' }),
        })
      );
    });
    await switchedToB1;

    // Draft and unsubmitted player input clear automatically; A's players and title are gone
    await expect(page.getByText('AlicePlayer1')).toHaveCount(0, { timeout: 10_000 });
    await expect(page.getByText('AlicePlayer2')).toHaveCount(0);
    await expect(page.getByLabel('Tournament Name')).toHaveValue('');
    await expect(page.getByPlaceholder('Enter player name')).toHaveValue('');
    await page.getByRole('button', { name: 'Add player' }).click();
    await expect(page.getByText('Alice Unsubmitted')).toHaveCount(0);

    // 2. Account A opens the native backup file picker, then session switches to Account B before a file is chosen
    await mockSession(page, USER);
    await mockSyncApi(page, { userId: USER.id, records: aliceRecords });
    await page.goto('/');
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    const aliceBackup = JSON.stringify({
      version: 1,
      exportedAt: '2026-11-01T12:00:00.000Z',
      appName: 'bracket-maker',
      data: {
        tournaments: [
          {
            id: 'alice-backup-t1',
            name: 'Alice Backup Cup',
            format: 'single-elimination',
            status: 'draft',
            players: [
              { id: 'ap1', name: 'AP1', seed: 1 },
              { id: 'ap2', name: 'AP2', seed: 2 },
            ],
            matches: [],
            createdAt: '2026-11-01T12:00:00.000Z',
            completedAt: null,
          },
        ],
        playerLists: [],
      },
    });

    const [staleChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Import backup' }).click(),
    ]);

    await mockSession(page, USER_B);
    await mockSyncApi(page, { userId: USER_B.id, records: bobRecords });
    const switchedToBPicker = page.waitForResponse(
      (res) => res.url().includes('/api/auth/get-session') && res.status() === 200
    );
    await page.evaluate(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'better-auth.message',
          newValue: JSON.stringify({ event: 'session', data: { trigger: 'getSession' }, clientId: 'other-tab-picker' }),
        })
      );
    });
    await switchedToBPicker;
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    // Selecting a file in Account A's open picker after switching to Account B is discarded
    await staleChooser.setFiles({
      name: 'alice-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(aliceBackup),
    });
    await expect(page.getByRole('heading', { name: 'Restore Backup' })).toHaveCount(0);

    // 3. Account A opens a backup confirmation modal, then session switches to Account B before confirmation
    await mockSession(page, USER);
    await mockSyncApi(page, { userId: USER.id, records: aliceRecords });
    await page.goto('/');
    await expect(syncStatus(page)).toHaveAttribute('data-status', 'synced');

    const [aliceChooser] = await Promise.all([
      page.waitForEvent('filechooser'),
      page.getByRole('button', { name: 'Import backup' }).click(),
    ]);
    await aliceChooser.setFiles({
      name: 'alice-backup.json',
      mimeType: 'application/json',
      buffer: Buffer.from(aliceBackup),
    });
    await expect(page.getByRole('heading', { name: 'Restore Backup' })).toBeVisible();

    // Switch session to Account B while confirmation modal is open (simulating another tab signing in)
    await mockSession(page, USER_B);
    await mockSyncApi(page, { userId: USER_B.id, records: bobRecords });
    const switchedToB2 = page.waitForResponse(
      (res) => res.url().includes('/api/auth/get-session') && res.status() === 200
    );
    await page.evaluate(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'better-auth.message',
          newValue: JSON.stringify({ event: 'session', data: { trigger: 'getSession' }, clientId: 'other-tab-2' }),
        })
      );
    });
    await switchedToB2;

    // Confirmation dialog closes immediately and neither B nor guest receives A's backup
    await expect(page.getByRole('heading', { name: 'Restore Backup' })).toHaveCount(0, { timeout: 10_000 });
    const storedAfter = await page.evaluate(
      ({ keys, userB }) => ({
        bobTournaments: localStorage.getItem(`${keys.TOURNAMENTS}:${userB}`) ?? '',
        guestTournaments: localStorage.getItem(keys.TOURNAMENTS) ?? '',
        bobLists: localStorage.getItem(`${keys.PLAYER_LISTS}:${userB}`) ?? '',
        guestLists: localStorage.getItem(keys.PLAYER_LISTS) ?? '',
      }),
      { keys: STORAGE_KEYS, userB: USER_B.id }
    );
    expect(storedAfter.bobTournaments).toContain('Bob Existing Cup');
    expect(storedAfter.bobTournaments).not.toContain('Alice Backup Cup');
    expect(storedAfter.guestTournaments).not.toContain('Alice Backup Cup');
    expect(storedAfter.bobLists).not.toContain('AlicePlayer1');
    expect(storedAfter.guestLists).not.toContain('AlicePlayer1');
  });
});
