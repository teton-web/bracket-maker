import { expect, test, type Page } from '@playwright/test';
import { createTournament, resetApp } from '../fixtures/test-utils';
import { mockSession, mockSyncApi } from '../fixtures/auth-mocks';

// WCP bm-9: share links. Unknown and malformed /t/<slug> links 404 (page and OG image),
// the share API answers 401 without a session, and guests see a sign-in hint instead of
// share controls. The owner's create / copy / revoke UI runs against a mocked session,
// sync API and share API (no real account). Rendering a real shared bracket from
// Postgres is checked by hand against the Neon dev branch, not in this suite.

const PLAYERS = ['Ann', 'Bob', 'Cid', 'Dee'];

function randomSlug() {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Buffer.from(bytes).toString('base64url');
}

test.describe('Public share pages', () => {
  test('an unknown link is a 404, page and images alike', async ({ page, request }) => {
    const slug = randomSlug();
    const response = await page.goto(`/t/${slug}`);
    expect(response?.status()).toBe(404);
    await expect(page.getByText('This page could not be found.')).toBeVisible();
    await expect(page.getByTestId('shared-tournament')).toHaveCount(0);

    expect((await request.get(`/t/${slug}/opengraph-image`)).status()).toBe(404);
    expect((await request.get(`/t/${slug}/twitter-image`)).status()).toBe(404);
  });

  test('a malformed link is a 404', async ({ page }) => {
    for (const slug of ['not-a-real-link', 'x'.repeat(40)]) {
      const response = await page.goto(`/t/${slug}`);
      expect(response?.status()).toBe(404);
    }
  });

  test('is reachable without signing in (no redirect to sign-in)', async ({ page }) => {
    await page.goto(`/t/${randomSlug()}`);
    expect(new URL(page.url()).pathname).toMatch(/^\/t\//);
  });
});

test.describe('Share API without a session', () => {
  test('answers 401', async ({ request }) => {
    expect((await request.get('/api/shares?tournamentId=abc')).status()).toBe(401);
    expect((await request.post('/api/shares', { data: { tournamentId: 'abc' } })).status()).toBe(401);
    expect((await request.delete(`/api/shares/${randomSlug()}`)).status()).toBe(401);
  });
});

async function openShareDialog(page: Page) {
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Share tournament' })).toBeVisible();
}

test.describe('Share controls', () => {
  test.beforeEach(async ({ page }) => {
    await resetApp(page);
  });

  test('guests get a sign-in hint and no share controls', async ({ page }) => {
    await createTournament(page, { name: 'Guest Share Night', format: 'Single Elimination', players: PLAYERS });
    await openShareDialog(page);
    const hint = page.getByTestId('share-hint');
    await expect(hint).toContainText('Sign in to share');
    await expect(hint.getByRole('link', { name: 'Sign in to share' })).toHaveAttribute('href', '/auth/sign-in');
    await expect(page.getByRole('button', { name: 'Create share link' })).toHaveCount(0);
    await expect(page.getByTestId('share-links')).toHaveCount(0);
  });

  test('a signed-in owner of a tournament that is not synced gets a hint', async ({ page }) => {
    await mockSession(page);
    await mockSyncApi(page, { status: 503 });
    await page.reload();
    await createTournament(page, { name: 'Local Only Night', format: 'Single Elimination', players: PLAYERS });
    await openShareDialog(page);
    await expect(page.getByTestId('share-hint')).toContainText("isn't available");
    await expect(page.getByRole('button', { name: 'Create share link' })).toHaveCount(0);
  });

  test('a signed-in owner creates, copies and revokes a link', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await mockSession(page);
    const sync = await mockSyncApi(page);
    const slugs = [randomSlug(), randomSlug()];
    const revoked: string[] = [];
    await page.route('**/api/shares**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() === 'GET') return route.fulfill({ json: { shares: [] } });
      if (request.method() === 'POST') {
        const { tournamentId } = request.postDataJSON() as { tournamentId: string };
        const slug = slugs.shift()!;
        return route.fulfill({
          status: 201,
          json: { share: { slug, tournamentId, createdAt: new Date().toISOString(), revokedAt: null } },
        });
      }
      if (request.method() === 'DELETE') {
        revoked.push(url.pathname.split('/').pop()!);
        return route.fulfill({ status: 204 });
      }
      return route.fulfill({ status: 405 });
    });
    await page.reload();

    const id = await createTournament(page, { name: 'Shared Night', format: 'Single Elimination', players: PLAYERS });
    // Wait until the tournament is in the (mocked) account
    await expect.poll(() => sync.records.has(`tournaments/${id}`)).toBe(true);
    await expect(page.getByTestId('sync-status').first()).toHaveAttribute('data-status', 'synced');

    await openShareDialog(page);
    await expect(page.getByText('No links yet.')).toBeVisible();
    const firstSlug = slugs[0];
    await page.getByRole('button', { name: 'Create share link' }).click();
    const link = page.getByTestId('share-link');
    await expect(link).toHaveCount(1);
    const url = await link.getByRole('textbox', { name: 'Share link' }).inputValue();
    expect(url).toMatch(new RegExp(`/t/${firstSlug}$`));

    await link.getByRole('button', { name: 'Copy' }).click();
    await expect(page.getByText('Link copied')).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);

    page.once('dialog', (dialog) => void dialog.accept());
    await link.getByRole('button', { name: 'Revoke' }).click();
    await expect(page.getByTestId('share-link')).toHaveCount(0);
    await expect(page.getByText('Link revoked')).toBeVisible();
    expect(revoked).toEqual([firstSlug]);
  });

  test('Create waits for the links made earlier, so their late answer never hides a new link (Codex PR #7 second review)', async ({
    page,
  }) => {
    await mockSession(page);
    const sync = await mockSyncApi(page);
    const [earlier, created] = [randomSlug(), randomSlug()];
    let answerList!: () => void;
    const listAnswered = new Promise<void>((resolve) => (answerList = resolve));
    const share = (slug: string, tournamentId: string) => ({ slug, tournamentId, createdAt: new Date().toISOString(), revokedAt: null });
    await page.route('**/api/shares**', async (route) => {
      const request = route.request();
      const tournamentId = new URL(request.url()).searchParams.get('tournamentId') ?? '';
      if (request.method() === 'GET') {
        await listAnswered; // the server read the links, but the answer is slow to arrive
        return route.fulfill({ json: { shares: [share(earlier, tournamentId)] } });
      }
      if (request.method() === 'POST') {
        const body = request.postDataJSON() as { tournamentId: string };
        return route.fulfill({ status: 201, json: { share: share(created, body.tournamentId) } });
      }
      return route.fulfill({ status: 405 });
    });
    await page.reload();

    const id = await createTournament(page, { name: 'Slow Links Night', format: 'Single Elimination', players: PLAYERS });
    await expect.poll(() => sync.records.has(`tournaments/${id}`)).toBe(true);
    await expect(page.getByTestId('sync-status').first()).toHaveAttribute('data-status', 'synced');

    await openShareDialog(page);
    await expect(page.getByText('Loading links…')).toBeVisible();
    const create = page.getByRole('button', { name: 'Create share link' });
    await expect(create).toBeDisabled();

    answerList();
    await expect(page.getByTestId('share-link')).toHaveCount(1);
    await create.click();
    await expect(page.getByText('Share link created')).toBeVisible();
    const urls = page.getByTestId('share-link').getByRole('textbox', { name: 'Share link' });
    await expect(urls).toHaveCount(2);
    await expect(urls.nth(0)).toHaveValue(new RegExp(`/t/${earlier}$`));
    await expect(urls.nth(1)).toHaveValue(new RegExp(`/t/${created}$`));
  });
});
