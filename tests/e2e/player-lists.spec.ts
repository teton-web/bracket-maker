import { expect, test } from '@playwright/test';
import { addPlayers, captureDownload, resetApp } from '../fixtures/test-utils';
import { MAX_NAME_LENGTH, MAX_PLAYER_LIST_PLAYERS } from '../../lib/validators';

const savedList = (page: import('@playwright/test').Page, name: string) =>
  page.getByRole('button', { name: new RegExp(name) });

test.beforeEach(async ({ page }) => {
  await resetApp(page);
  await page.goto('/players');
});

test.describe('Player lists', () => {
  test('creates, edits and deletes a saved list', async ({ page }) => {
    await expect(page.getByText('No saved lists yet')).toBeVisible();

    await page.getByLabel('List Name').fill('Office League');
    await addPlayers(page, ['Ana', 'Ben', 'Cal']);
    await page.getByRole('button', { name: 'Save List' }).click();
    await expect(savedList(page, 'Office League')).toContainText('3 players');

    await savedList(page, 'Office League').click();
    await page.getByRole('button', { name: 'Edit' }).click();
    await addPlayers(page, ['Dee']);
    await page.getByRole('button', { name: 'Update List' }).click();
    await expect(savedList(page, 'Office League')).toContainText('4 players');

    page.once('dialog', (dialog) => dialog.accept());
    await page.getByRole('button', { name: 'Delete' }).click();
    await expect(page.getByText('No saved lists yet')).toBeVisible();
  });

  test('requires a name and at least one player', async ({ page }) => {
    await page.getByRole('button', { name: 'Save List' }).click();
    await expect(page.getByText('Please enter a list name')).toBeVisible();

    await page.getByLabel('List Name').fill('Empty');
    await page.getByRole('button', { name: 'Save List' }).click();
    await expect(page.getByText('Please add at least one player')).toBeVisible();
  });

  test('imports a CSV file and exports it again', async ({ page }) => {
    await page.locator('#import-file-input').setInputFiles({
      name: 'darts.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from('name\nAna\nBen\nCal\n'),
    });
    await expect(page.getByLabel('List Name')).toHaveValue('darts');
    await expect(page.getByTestId('player-name')).toHaveText(['Ana', 'Ben', 'Cal']);
    await page.getByRole('button', { name: 'Save List' }).click();

    await savedList(page, 'darts').click();
    const csv = await captureDownload(page, () => page.getByRole('button', { name: 'Export CSV' }).click());
    expect(csv.content.trim().split('\n')).toEqual(['name', 'Ana', 'Ben', 'Cal']);

    const json = await captureDownload(page, () => page.getByRole('button', { name: 'Export JSON' }).click());
    expect(JSON.parse(json.content)).toMatchObject({ name: 'darts', players: ['Ana', 'Ben', 'Cal'] });
  });

  test('rejects unsupported files', async ({ page }) => {
    await page.locator('#import-file-input').setInputFiles({
      name: 'notes.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('Ana'),
    });
    await expect(page.getByText('Unsupported file format. Please use CSV or JSON.')).toBeVisible();
  });

  test('a saved list can seed a new tournament', async ({ page }) => {
    await page.getByLabel('List Name').fill('Regulars');
    await addPlayers(page, ['Ana', 'Ben']);
    await page.getByRole('button', { name: 'Save List' }).click();

    await page.goto('/tournament/new');
    await page.getByRole('combobox').filter({ hasText: 'Load saved list...' }).selectOption({ label: 'Regulars (2 players)' });
    await expect(page.getByTestId('player-name')).toHaveText(['Ana', 'Ben']);
  });

  test('blocks adding or importing more than MAX_PLAYER_LIST_PLAYERS players', async ({ page }) => {
    test.slow();
    await page.evaluate((maxPlayers) => {
      const now = new Date().toISOString();
      window.localStorage.setItem(
        'bracket-maker-player-lists',
        JSON.stringify([
          {
            id: 'max-list',
            name: 'Full Roster',
            players: Array.from({ length: maxPlayers }, (_, i) => ({ name: `Player ${i + 1}` })),
            createdAt: now,
            updatedAt: now,
          },
        ])
      );
    }, MAX_PLAYER_LIST_PLAYERS);

    await page.reload();
    await savedList(page, 'Full Roster').click();
    await page.getByRole('button', { name: 'Edit' }).click();

    // Adding a 1,025th player is blocked with a visible error
    await page.getByPlaceholder('Enter player name').fill('Player 1025');
    await page.getByRole('button', { name: 'Add player' }).click();
    await expect(page.locator('main').getByRole('alert')).toContainText(
      `at most ${MAX_PLAYER_LIST_PLAYERS} players`
    );

    await page.getByRole('button', { name: 'Update List' }).click();
    await expect(savedList(page, 'Full Roster')).toContainText(`${MAX_PLAYER_LIST_PLAYERS} players`);

    // Importing a file with 1,025 players is rejected with a visible error
    const oversizedCsv = ['name', ...Array.from({ length: MAX_PLAYER_LIST_PLAYERS + 1 }, (_, i) => `P${i + 1}`)].join(
      '\n'
    );
    await page.locator('#import-file-input').setInputFiles({
      name: 'too-big.csv',
      mimeType: 'text/csv',
      buffer: Buffer.from(oversizedCsv),
    });
    await expect(page.locator('main').getByRole('alert')).toContainText(
      `at most ${MAX_PLAYER_LIST_PLAYERS} players`
    );
    await expect(savedList(page, 'Full Roster')).toContainText(`${MAX_PLAYER_LIST_PLAYERS} players`);
  });

  test('caps list name, player name, and imported names at MAX_NAME_LENGTH characters', async ({ page }) => {
    const expectedListName = 'L'.repeat(MAX_NAME_LENGTH);
    const expectedRenamedList = 'R'.repeat(MAX_NAME_LENGTH);
    const expectedPlayerName = 'P'.repeat(MAX_NAME_LENGTH);

    const listInput = page.getByLabel('List Name');
    await expect(listInput).toHaveAttribute('maxlength', String(MAX_NAME_LENGTH));
    await listInput.fill(`${expectedListName}EXTRA`);
    await expect(listInput).toHaveValue(expectedListName);

    const playerInput = page.getByPlaceholder('Enter player name');
    await expect(playerInput).toHaveAttribute('maxlength', String(MAX_NAME_LENGTH));
    await playerInput.fill(`${expectedPlayerName}EXTRA`);
    await expect(playerInput).toHaveValue(expectedPlayerName);
    await page.getByRole('button', { name: 'Add player' }).click();

    await page.getByRole('button', { name: 'Save List' }).click();
    await savedList(page, expectedListName).click();
    await page.getByRole('button', { name: 'Edit' }).click();

    await listInput.fill(`${expectedRenamedList}OVERFLOW`);
    await expect(listInput).toHaveValue(expectedRenamedList);
    await page.getByRole('button', { name: 'Update List' }).click();

    // Importing a JSON file with over-long names clamps both list and player names
    const importedListName = 'J'.repeat(MAX_NAME_LENGTH);
    const importedPlayerName = 'Q'.repeat(MAX_NAME_LENGTH);
    await page.getByRole('button', { name: 'New List' }).click();
    await page.locator('#import-file-input').setInputFiles({
      name: 'long-roster.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({
          name: `${importedListName}TAIL`,
          players: [`${importedPlayerName}TAIL`, 'Ana'],
        })
      ),
    });
    await expect(listInput).toHaveValue(importedListName);
    await expect(page.getByTestId('player-name')).toHaveText([importedPlayerName, 'Ana']);
    await page.getByRole('button', { name: 'Save List' }).click();

    const stored = await page.evaluate(
      () =>
        JSON.parse(window.localStorage.getItem('bracket-maker-player-lists') ?? '[]') as Array<{
          name: string;
          players: Array<{ name: string }>;
        }>
    );
    expect(stored).toHaveLength(2);
    expect(stored[0].name).toBe(expectedRenamedList);
    expect(stored[0].players[0].name).toBe(expectedPlayerName);
    expect(stored[1].name).toBe(importedListName);
    expect(stored[1].players[0].name).toBe(importedPlayerName);
  });
});
