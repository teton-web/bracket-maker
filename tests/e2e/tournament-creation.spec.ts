import { expect, test } from '@playwright/test';
import { addPlayers, createTournament, matchCards, resetApp, statusBadge } from '../fixtures/test-utils';
import { PLAYERS_4 } from '../fixtures/players';
import {
  MAX_NAME_LENGTH,
  MAX_ROUND_ROBIN_PLAYERS,
  MAX_ROUND_ROBIN_ROUNDS,
  getMaxPlayersForFormat,
} from '../../lib/validators';

const FOUR = PLAYERS_4.players.map((p) => p.name);

test.describe('Creating a tournament', () => {
  test.beforeEach(async ({ page }) => {
    await resetApp(page);
    await page.goto('/tournament/new');
  });

  test('double elimination is the default format', async ({ page }) => {
    await expect(page.getByRole('button', { name: 'Double Elimination' })).toHaveAttribute('aria-pressed', 'true');
  });

  test('requires a name and enough players', async ({ page }) => {
    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page.getByText('Please enter a tournament name')).toBeVisible();

    await page.getByLabel('Tournament Name').fill('Too Small');
    await addPlayers(page, ['Solo']);
    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page.getByText('Please add at least 2 players for this format')).toBeVisible();
    await expect(page).toHaveURL(/\/tournament\/new$/);
  });

  test('group stage needs at least 4 players', async ({ page }) => {
    await page.getByLabel('Tournament Name').fill('Groups');
    await page.getByRole('button', { name: 'Group Stage + Knockout' }).click();
    await addPlayers(page, ['A', 'B', 'C']);
    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page.getByText('Please add at least 4 players for this format')).toBeVisible();
  });

  test('adds players in seed order and renumbers seeds after a removal', async ({ page }) => {
    await addPlayers(page, FOUR);
    await expect(page.getByTestId('player-name')).toHaveText(FOUR);

    await page.getByTestId('player').filter({ hasText: 'Bob' }).getByTestId('remove-player').click();
    await expect(page.getByTestId('player-name')).toHaveText(['Alice', 'Charlie', 'Diana']);
    await expect(page.getByTestId('player').filter({ hasText: 'Charlie' })).toContainText('2');
  });

  test('shuffle keeps the same players', async ({ page }) => {
    await addPlayers(page, FOUR);
    await page.getByRole('button', { name: 'Shuffle' }).click();
    await expect(page.getByText('Players shuffled!')).toBeVisible();
    const names = await page.getByTestId('player-name').allTextContents();
    expect([...names].sort()).toEqual([...FOUR].sort());
  });

  test('shows Swiss and group stage settings with sensible defaults', async ({ page }) => {
    await page.getByRole('button', { name: 'Swiss System' }).click();
    await expect(page.getByLabel('Number of Rounds')).toHaveValue('3');
    await page.getByRole('button', { name: 'Qualification Mode' }).click();
    await expect(page.getByLabel('Wins to Qualify')).toHaveValue('3');
    await expect(page.getByLabel('Number of Qualifiers')).toHaveValue('8');

    await page.getByRole('button', { name: 'Group Stage + Knockout' }).click();
    await expect(page.getByLabel('Number of Groups')).toHaveValue('2');
    await expect(page.getByLabel('Players Advancing Per Group')).toHaveValue('2');
    await expect(page.getByLabel('Knockout Format')).toHaveValue('single-elimination');
  });

  test('Create & Start opens an active tournament', async ({ page }) => {
    await createTournament(page, { name: 'Friday Night', format: 'Single Elimination', players: FOUR });
    await expect(statusBadge(page)).toHaveText('Status: active');
    await expect(matchCards(page)).toHaveCount(3);
  });

  test('Save Draft can be started later', async ({ page }) => {
    await createTournament(page, { name: 'Later', format: 'Single Elimination', players: FOUR, mode: 'draft' });
    await expect(statusBadge(page)).toHaveText('Status: draft');
    await expect(page.getByText('Tournament is in draft mode')).toBeVisible();

    await page.getByRole('button', { name: 'Start Tournament' }).click();
    await expect(statusBadge(page)).toHaveText('Status: active');
  });

  test('saves the current players as a reusable list', async ({ page }) => {
    await addPlayers(page, FOUR);
    await page.getByRole('button', { name: 'Save as List' }).click();
    await page.getByLabel('List Name').fill('Regulars');
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Player list saved successfully!')).toBeVisible();

    await page.reload();
    await page.getByRole('combobox').filter({ hasText: 'Load saved list...' }).selectOption({ label: 'Regulars (4 players)' });
    await expect(page.getByTestId('player-name')).toHaveText(FOUR);
  });

  test('enforces the round-robin player limit and creates a max-size round-robin schedule', async ({ page }) => {
    test.slow();
    await page.evaluate((maxPlayers) => {
      const now = new Date().toISOString();
      const makeList = (id: string, name: string, count: number) => ({
        id,
        name,
        players: Array.from({ length: count }, (_, i) => ({ name: `Player ${i + 1}` })),
        createdAt: now,
        updatedAt: now,
      });
      window.localStorage.setItem(
        'bracket-maker-player-lists',
        JSON.stringify([
          makeList('list-over', 'Over Limit', maxPlayers + 1),
          makeList('list-max', 'At Limit', maxPlayers),
        ])
      );
    }, MAX_ROUND_ROBIN_PLAYERS);

    await page.reload();
    await page.getByLabel('Tournament Name').fill('Big Round Robin');
    await page.getByRole('button', { name: 'Round Robin' }).click();

    await page
      .getByRole('combobox')
      .filter({ hasText: 'Load saved list...' })
      .selectOption({ label: `Over Limit (${MAX_ROUND_ROBIN_PLAYERS + 1} players)` });
    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page.getByText(`Round robin supports at most ${MAX_ROUND_ROBIN_PLAYERS} players`)).toBeVisible();
    await expect(page).toHaveURL(/\/tournament\/new$/);

    await page
      .getByRole('combobox')
      .filter({ hasText: 'Load saved list...' })
      .selectOption({ label: `At Limit (${MAX_ROUND_ROBIN_PLAYERS} players)` });
    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page).toHaveURL(/\/tournament\/[^/]+$/, { timeout: 30_000 });
    await expect(statusBadge(page)).toHaveText('Status: active', { timeout: 45_000 });

    const stored = await page.evaluate(() => {
      const raw = window.localStorage.getItem('bracket-maker-tournaments');
      return raw ? JSON.parse(raw) : [];
    });
    expect(stored).toHaveLength(1);
    expect(stored[0].players).toHaveLength(MAX_ROUND_ROBIN_PLAYERS);
    expect(stored[0].matches).toHaveLength((MAX_ROUND_ROBIN_PLAYERS * (MAX_ROUND_ROBIN_PLAYERS - 1)) / 2);
    const highestRound = stored[0].matches.reduce(
      (max: number, match: { round: number }) => Math.max(max, match.round),
      0
    );
    expect(highestRound).toBe(MAX_ROUND_ROBIN_ROUNDS);
  });

  test('enforces the projected schedule limit for group-knockout and keeps the max allowed schedule after reload', async ({
    page,
  }) => {
    test.slow();
    const gkConfig = {
      groupCount: 4,
      advancePerGroup: 2,
      knockoutFormat: 'single-elimination' as const,
    };
    const maxPlayers = getMaxPlayersForFormat('group-knockout', gkConfig);

    await page.evaluate((limit) => {
      const now = new Date().toISOString();
      const makeList = (id: string, name: string, count: number) => ({
        id,
        name,
        players: Array.from({ length: count }, (_, i) => ({ name: `Player ${i + 1}` })),
        createdAt: now,
        updatedAt: now,
      });
      window.localStorage.setItem(
        'bracket-maker-player-lists',
        JSON.stringify([
          makeList('gk-over', 'GK Over Limit', limit + 1),
          makeList('gk-max', 'GK At Limit', limit),
        ])
      );
    }, maxPlayers);

    await page.reload();
    await page.getByLabel('Tournament Name').fill('Big Group Knockout');
    await page.getByRole('button', { name: 'Group Stage + Knockout' }).click();

    // One over max allowed is blocked for both draft and start
    await page
      .getByRole('combobox')
      .filter({ hasText: 'Load saved list...' })
      .selectOption({ label: `GK Over Limit (${maxPlayers + 1} players)` });
    await expect(page.getByLabel('Number of Groups')).toHaveValue('4');
    await expect(page.locator('main').getByRole('alert')).toBeVisible();

    await page.getByRole('button', { name: 'Save Draft' }).click();
    await expect(page.getByText(/This schedule projects .* exceeding the limit/)).toBeVisible();
    await expect(page).toHaveURL(/\/tournament\/new$/);

    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page).toHaveURL(/\/tournament\/new$/);
    const storedWhenBlocked = await page.evaluate(() =>
      JSON.parse(window.localStorage.getItem('bracket-maker-tournaments') ?? '[]')
    );
    expect(storedWhenBlocked).toHaveLength(0);

    // Exact max allowed creates, starts, persists, and survives a reload without being dropped
    await page
      .getByRole('combobox')
      .filter({ hasText: 'Load saved list...' })
      .selectOption({ label: `GK At Limit (${maxPlayers} players)` });
    await expect(page.locator('main').getByRole('alert')).toHaveCount(0);
    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page).toHaveURL(/\/tournament\/[^/]+$/, { timeout: 30_000 });
    await expect(statusBadge(page)).toHaveText('Status: active', { timeout: 45_000 });

    const stored = await page.evaluate(() => {
      const raw = window.localStorage.getItem('bracket-maker-tournaments');
      return raw ? JSON.parse(raw) : [];
    });
    expect(stored).toHaveLength(1);
    expect(stored[0].players).toHaveLength(maxPlayers);
    expect(stored[0].matches).toHaveLength(5940);

    // Reload verifies partitionTournaments keeps the started schedule readable
    await page.reload();
    await expect(statusBadge(page)).toHaveText('Status: active', { timeout: 30_000 });
    await expect(page.getByRole('heading', { level: 1, name: 'Big Group Knockout' })).toBeVisible();
  });

  test('caps tournament, player, and save-as-list name inputs at MAX_NAME_LENGTH characters', async ({ page }) => {
    const expectedTournamentName = 'T'.repeat(MAX_NAME_LENGTH);
    const expectedPlayerName = 'P'.repeat(MAX_NAME_LENGTH);
    const expectedListName = 'L'.repeat(MAX_NAME_LENGTH);

    const tournamentInput = page.getByLabel('Tournament Name');
    await expect(tournamentInput).toHaveAttribute('maxlength', String(MAX_NAME_LENGTH));
    await tournamentInput.fill(`${expectedTournamentName}EXTRA`);
    await expect(tournamentInput).toHaveValue(expectedTournamentName);

    const playerInput = page.getByPlaceholder('Enter player name');
    await expect(playerInput).toHaveAttribute('maxlength', String(MAX_NAME_LENGTH));
    await playerInput.fill(`${expectedPlayerName}EXTRA`);
    await expect(playerInput).toHaveValue(expectedPlayerName);
    await page.getByRole('button', { name: 'Add player' }).click();

    await addPlayers(page, ['Bob']);
    await expect(page.getByTestId('player-name')).toHaveText([expectedPlayerName, 'Bob']);

    await page.getByRole('button', { name: 'Save as List' }).click();
    const listNameInput = page.getByLabel('List Name');
    await expect(listNameInput).toHaveAttribute('maxlength', String(MAX_NAME_LENGTH));
    await listNameInput.fill(`${expectedListName}EXTRA`);
    await expect(listNameInput).toHaveValue(expectedListName);
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(page.getByText('Player list saved successfully!')).toBeVisible();

    await page.getByRole('button', { name: 'Single Elimination' }).click();
    await page.getByRole('button', { name: 'Create & Start Tournament' }).click();
    await expect(page).toHaveURL(/\/tournament\/[^/]+$/);

    const persisted = await page.evaluate(() => ({
      tournaments: JSON.parse(window.localStorage.getItem('bracket-maker-tournaments') ?? '[]') as Array<{
        name: string;
        players: Array<{ name: string }>;
      }>,
      lists: JSON.parse(window.localStorage.getItem('bracket-maker-player-lists') ?? '[]') as Array<{
        name: string;
        players: Array<{ name: string }>;
      }>,
    }));

    expect(persisted.tournaments[0].name).toBe(expectedTournamentName);
    expect(persisted.tournaments[0].players[0].name).toBe(expectedPlayerName);
    expect(persisted.lists[0].name).toBe(expectedListName);
    expect(persisted.lists[0].players[0].name).toBe(expectedPlayerName);
  });
});
