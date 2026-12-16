import { expect, test, type Page } from '@playwright/test';
import { createTournament, resetApp } from '../fixtures/test-utils';
import { E2E_USER, mockSession, mockSyncApi } from '../fixtures/auth-mocks';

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

  test('direct visit and client-side navigation omit the slug from analytics and auth headers', async ({ page }) => {
    const slug = 'SynthSlug01234567890AB';
    const authReferers: string[] = [];
    const analyticsUrls: string[] = [];
    page.on('request', (req) => {
      const url = req.url();
      const pathname = new URL(url).pathname;
      if (pathname.startsWith('/api/auth/')) {
        const referer = req.headers()['referer'] ?? '';
        authReferers.push(referer);
      }
      if (url.includes('/_vercel/insights') || url.includes('vercel-scripts.com')) {
        analyticsUrls.push(url);
      }
    });

    // Direct visit to /t/<slug>
    const direct = await page.goto(`/t/${slug}`);
    expect(direct?.headers()['referrer-policy']).toBe('no-referrer');
    expect(direct?.headers()['cache-control']).toBe('no-store');
    expect(direct?.headers()['content-security-policy']).toBe("frame-ancestors 'none'");
    expect(direct?.headers()['x-frame-options']).toBe('DENY');

    const directVaq = await page.evaluate(() => (window as unknown as { vaq?: unknown[] }).vaq ?? null);
    expect(directVaq).toBeNull();

    // Even a same-origin session fetch from /t/<slug> carries no slug in Referer
    await page.evaluate(() => fetch('/api/auth/get-session').catch(() => undefined));
    expect(authReferers.some((r) => r.includes(slug))).toBe(false);
    expect(analyticsUrls.some((u) => u.includes(slug))).toBe(false);

    // Client-side navigation from / onto /t/<slug>
    authReferers.length = 0;
    await page.route('https://leetlytics.com/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
    );
    const home = await page.goto('/');
    expect(home?.headers()['referrer-policy']).toBe('strict-origin');
    expect(home?.headers()['content-security-policy']).toBe("frame-ancestors 'none'");
    expect(home?.headers()['x-frame-options']).toBe('DENY');

    // Wait for AppAnalytics to hydrate on / before simulating client-side navigation.
    await expect(page.locator('script#leetlytics')).toHaveCount(1);

    const shareNavResponse = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === `/t/${slug}`
    );
    await page.evaluate((target) => {
      window.history.pushState(null, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, `/t/${slug}`);
    expect((await shareNavResponse).status()).toBe(404);
    await page.waitForURL((url) => url.pathname === `/t/${slug}`, { waitUntil: 'domcontentloaded' });
    await page.evaluate(() => fetch('/api/auth/get-session').catch(() => undefined));

    const navVaq = await page.evaluate(() => JSON.stringify((window as unknown as { vaq?: unknown[] }).vaq ?? []));
    expect(navVaq).not.toContain(slug);
    expect(authReferers.some((r) => r.includes(slug))).toBe(false);
  });

  test('loads LeetLytics on / and omits it on /t/* share routes', async ({ page, request }) => {
    const leetlyticsSrc = 'https://leetlytics.com/js/leetlytics.js';
    const workspaceKey = 'wk_admin_N150Fa3u0Lvpd_d-5OI-U-yjUNQ4UbZ_';
    const leetlyticsRequests: string[] = [];

    // Stub third-party script requests so the test stays deterministic and never hits live analytics.
    await page.route('https://leetlytics.com/**', async (route) => {
      leetlyticsRequests.push(route.request().url());
      await route.fulfill({
        status: 200,
        contentType: 'application/javascript',
        body: '',
      });
    });

    for (const shareUrl of ['/t/missing', `/t/${randomSlug()}`, '/t', '/t/missing/extra']) {
      const doc = await request.get(shareUrl);
      const html = await doc.text();
      expect(html).not.toContain(workspaceKey);
      expect(html).not.toContain('leetlytics.com/js/leetlytics.js');

      const response = await page.goto(shareUrl);
      expect(response?.status()).toBe(404);
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(300);
      await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(0);
      await expect(page.locator(`script[data-workspace-key="${workspaceKey}"]`)).toHaveCount(0);
      expect(leetlyticsRequests).toEqual([]);
    }

    await page.goto('/');
    const script = page.locator(`script[src="${leetlyticsSrc}"]`);
    await expect(script).toHaveCount(1);
    await expect(script).toHaveAttribute('data-workspace-key', workspaceKey);
    expect(await script.evaluate((el: HTMLScriptElement) => el.async)).toBe(true);
    await expect.poll(() => leetlyticsRequests).toContain(leetlyticsSrc);
  });

  test('unloads LeetLytics before client-side navigations into /t/* share routes', async ({ page }) => {
    const leetlyticsSrc = 'https://leetlytics.com/js/leetlytics.js';
    const workspaceKey = 'wk_admin_N150Fa3u0Lvpd_d-5OI-U-yjUNQ4UbZ_';
    const leetlyticsRequests: string[] = [];
    const documentNavigations: string[] = [];

    // Stub LeetLytics with an active SPA tracker that hooks pushState, replaceState,
    // popstate, and pagehide beacons so any leak of a share slug is caught.
    const trackerStub = `
      (function () {
        var send = function (kind, path) {
          fetch('https://leetlytics.com/collect?kind=' + encodeURIComponent(kind) + '&path=' + encodeURIComponent(path)).catch(function () {});
        };
        send('load', window.location.pathname);

        var origPush = window.history.pushState;
        window.history.pushState = function () {
          var result = origPush.apply(this, arguments);
          send('pushState', window.location.pathname);
          return result;
        };

        var origReplace = window.history.replaceState;
        window.history.replaceState = function () {
          var result = origReplace.apply(this, arguments);
          send('replaceState', window.location.pathname);
          return result;
        };

        window.addEventListener('popstate', function () {
          send('popstate', window.location.pathname);
        });

        window.addEventListener('pagehide', function () {
          navigator.sendBeacon('https://leetlytics.com/beacon?path=' + encodeURIComponent(window.location.pathname));
        });
      })();
    `;

    await page.route('https://leetlytics.com/**', async (route) => {
      const url = route.request().url();
      leetlyticsRequests.push(url);
      if (url === leetlyticsSrc) {
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: trackerStub,
        });
        return;
      }
      await route.fulfill({ status: 204, body: '' });
    });

    page.on('response', (res) => {
      if (res.request().isNavigationRequest()) {
        documentNavigations.push(new URL(res.url()).pathname);
      }
    });

    async function assertCleanShareDocument(expectedPathname: string, slugToCheck?: string) {
      await page.waitForURL((url) => url.pathname === expectedPathname, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle');
      await page.waitForTimeout(300);
      await expect(page.getByText('This page could not be found.')).toBeVisible();
      await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(0);
      await expect(page.locator('[data-workspace-key]')).toHaveCount(0);
      const html = await page.evaluate(() => document.documentElement.outerHTML);
      expect(html).not.toContain(workspaceKey);
      expect(html).not.toContain('leetlytics.com/js/leetlytics.js');
      for (const reqUrl of leetlyticsRequests) {
        if (slugToCheck) {
          expect(reqUrl).not.toContain(slugToCheck);
        }
        expect(reqUrl).not.toMatch(/path=(?:%2F|\/)t(?:%2F|\/|$|&)/i);
      }
    }

    // 1. Load / and verify normal non-share Next.js client navigation stays SPA and tracked.
    await page.goto('/');
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    await expect.poll(() => leetlyticsRequests.some((u) => u.includes('kind=load&path=%2F'))).toBe(true);

    documentNavigations.length = 0;
    await page.getByRole('link', { name: /Players/i }).first().click();
    await expect(page).toHaveURL(/\/players$/);
    await expect.poll(() => leetlyticsRequests.some((u) => u.includes('path=%2Fplayers'))).toBe(true);
    expect(documentNavigations).toEqual([]);

    // 2. Client-side pushState + popstate navigation from / into /t/<slug> forces a clean share load.
    const pushSlug = randomSlug();
    await page.goto('/');
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    await expect
      .poll(() => leetlyticsRequests.filter((u) => u.includes('kind=load&path=%2F')).length)
      .toBeGreaterThanOrEqual(2);

    documentNavigations.length = 0;
    const pushNav = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === `/t/${pushSlug}`
    );
    await page.evaluate((target) => {
      window.history.pushState(null, '', target);
      window.dispatchEvent(new PopStateEvent('popstate'));
    }, `/t/${pushSlug}`);
    const pushRes = await pushNav;
    expect(pushRes.status()).toBe(404);
    expect(pushRes.headers()['referrer-policy']).toBe('no-referrer');
    await assertCleanShareDocument(`/t/${pushSlug}`, pushSlug);
    expect(documentNavigations).toEqual([`/t/${pushSlug}`]);

    // 3. Real Next.js client navigation (/t/<slug> -> Dashboard / -> browser Back to /t/<slug>).
    const backSlug = randomSlug();
    const directRes = await page.goto(`/t/${backSlug}`);
    expect(directRes?.status()).toBe(404);
    await assertCleanShareDocument(`/t/${backSlug}`, backSlug);

    const loadsBeforeDashboard = leetlyticsRequests.filter((u) => u.includes('kind=load&path=%2F')).length;
    await page.getByRole('link', { name: /Dashboard/i }).first().click();
    await expect(page).toHaveURL(/\/$/);
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    await expect
      .poll(() => leetlyticsRequests.filter((u) => u.includes('kind=load&path=%2F')).length)
      .toBeGreaterThan(loadsBeforeDashboard);

    documentNavigations.length = 0;
    const backNav = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === `/t/${backSlug}`
    );
    await page.goBack();
    const backRes = await backNav;
    expect(backRes.status()).toBe(404);
    expect(backRes.headers()['referrer-policy']).toBe('no-referrer');
    await assertCleanShareDocument(`/t/${backSlug}`, backSlug);
    expect(documentNavigations).toEqual([`/t/${backSlug}`]);

    // 4. Client-side replaceState from / to bare /t forces a clean share load without reload loops.
    await page.goto('/');
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    documentNavigations.length = 0;
    const bareNav = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === '/t'
    );
    await page.evaluate(() => {
      window.history.replaceState(null, '', '/t');
    });
    expect((await bareNav).status()).toBe(404);
    await assertCleanShareDocument('/t');
    expect(documentNavigations).toEqual(['/t']);
  });

  test('recovers the LeetLytics share guard after a 204 or cancelled share navigation without pageshow', async ({
    page,
  }) => {
    const leetlyticsSrc = 'https://leetlytics.com/js/leetlytics.js';
    const leetlyticsRequests: string[] = [];
    const documentNavigations: string[] = [];

    await page.route('https://leetlytics.com/**', async (route) => {
      leetlyticsRequests.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    });

    page.on('response', (res) => {
      if (res.request().isNavigationRequest()) {
        documentNavigations.push(new URL(res.url()).pathname);
      }
    });

    await page.goto('/');
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    await expect.poll(() => leetlyticsRequests).toContain(leetlyticsSrc);

    // 1. Fulfill a forced share navigation with 204 No Content so the tracked document stays
    //    mounted without unloading or firing pageshow. Recovery must happen automatically.
    const noContentSlug = randomSlug();
    await page.route(`**/t/${noContentSlug}`, (route) => route.fulfill({ status: 204, body: '' }));

    const noContentAttempt = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === `/t/${noContentSlug}`
    );
    await page.evaluate((target) => {
      window.history.pushState(null, '', target);
    }, `/t/${noContentSlug}`);
    expect((await noContentAttempt).status()).toBe(204);

    // Without dispatching a synthetic pageshow, pushState, replaceState, Back/Forward, and SPA
    // links all resume once the guard recovers.
    documentNavigations.length = 0;
    await expect
      .poll(async () => {
        await page.evaluate(() => {
          window.history.pushState(null, '', '/players');
        });
        return new URL(page.url()).pathname;
      })
      .toBe('/players');

    await page.evaluate(() => {
      window.history.replaceState(null, '', '/players?recovered=1');
    });
    expect(new URL(page.url()).search).toBe('?recovered=1');

    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    await page.getByRole('link', { name: /Players/i }).first().click();
    await expect(page).toHaveURL(/\/players$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    expect(documentNavigations).toEqual([]);

    // 2. Cancelling an in-flight forced share navigation (window.stop(), same abort path as Escape)
    //    releases the latch immediately without waiting for the fallback timer or pageshow.
    const cancelledSlug = randomSlug();
    let releaseCancelledRoute = () => {};
    await page.route(`**/t/${cancelledSlug}`, async (route) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 600);
        releaseCancelledRoute = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      await route.fulfill({ status: 204, body: '' }).catch(() => {});
    });

    const cancelCheck = await page.evaluate((target) => {
      return new Promise<{ beforeStop: string; afterStop: string }>((resolve) => {
        window.history.pushState(null, '', target);
        setTimeout(() => {
          window.history.pushState(null, '', '/ignored-while-pending');
          const beforeStop = window.location.pathname;
          window.stop();
          window.history.pushState(null, '', '/players');
          const afterStop = window.location.pathname;
          resolve({ beforeStop, afterStop });
        }, 40);
      });
    }, `/t/${cancelledSlug}`);
    releaseCancelledRoute();

    expect(cancelCheck.beforeStop).toBe('/');
    expect(cancelCheck.afterStop).toBe('/players');
    await page.evaluate(() => {
      window.history.replaceState(null, '', '/');
    });
    expect(new URL(page.url()).pathname).toBe('/');

    // 3. Retrying a share-link click after recovery still forces a clean document navigation.
    const retrySlug = randomSlug();
    await page.evaluate((href) => {
      const link = document.createElement('a');
      link.href = href;
      link.textContent = 'Retry share link';
      link.dataset.testid = 'retry-share-link';
      document.body.appendChild(link);
    }, `/t/${retrySlug}`);

    documentNavigations.length = 0;
    const retryNav = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === `/t/${retrySlug}`
    );
    await page.getByTestId('retry-share-link').click();
    expect((await retryNav).status()).toBe(404);
    await page.waitForURL((url) => url.pathname === `/t/${retrySlug}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(0);
    expect(documentNavigations).toEqual([`/t/${retrySlug}`]);
  });

  test('resets the LeetLytics share guard after a persisted pageshow (bfcache restore)', async ({ page }) => {
    const leetlyticsSrc = 'https://leetlytics.com/js/leetlytics.js';
    const leetlyticsRequests: string[] = [];
    const documentNavigations: string[] = [];

    await page.route('https://leetlytics.com/**', async (route) => {
      leetlyticsRequests.push(route.request().url());
      await route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    });

    page.on('response', (res) => {
      if (res.request().isNavigationRequest()) {
        documentNavigations.push(new URL(res.url()).pathname);
      }
    });

    await page.goto('/');
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    await expect.poll(() => leetlyticsRequests).toContain(leetlyticsSrc);

    // Simulate entering bfcache: a forced share navigation starts and pagehide(persisted: true)
    // fires before the fallback recovery timer, keeping the latch held across the freeze.
    const latchedSlug = randomSlug();
    await page.route(`**/t/${latchedSlug}`, (route) => route.fulfill({ status: 204, body: '' }));

    const shareAttempt = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === `/t/${latchedSlug}`
    );
    await page.evaluate((target) => {
      window.history.pushState(null, '', target);
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    }, `/t/${latchedSlug}`);
    expect((await shareAttempt).status()).toBe(204);

    // Wait past the fallback recovery window to confirm pagehide kept the latch active for bfcache.
    await page.waitForTimeout(350);
    await page.evaluate(() => {
      window.history.pushState(null, '', '/players');
    });
    expect(new URL(page.url()).pathname).toBe('/');

    // Restoring from bfcache fires a persisted pageshow and unlocks SPA navigation + Back/Forward.
    documentNavigations.length = 0;
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    });
    await page.getByRole('link', { name: /Players/i }).first().click();
    await expect(page).toHaveURL(/\/players$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/$/);
    expect(documentNavigations).toEqual([]);

    // Subsequent share navigations from the restored tracked page still force a clean load.
    const nextSlug = randomSlug();
    const cleanShareNav = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === `/t/${nextSlug}`
    );
    await page.evaluate((target) => {
      window.history.pushState(null, '', target);
    }, `/t/${nextSlug}`);
    expect((await cleanShareNav).status()).toBe(404);
    await page.waitForURL((url) => url.pathname === `/t/${nextSlug}`, { waitUntil: 'domcontentloaded' });
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(0);
    expect(documentNavigations).toEqual([`/t/${nextSlug}`]);
  });

  test('image optimizer rejects share preview paths and accepts allowlisted static assets', async ({ request }) => {
    const slug = randomSlug();
    const ogRes = await request.get(`/_next/image?url=${encodeURIComponent(`/t/${slug}/opengraph-image`)}&w=1200&q=75`);
    expect(ogRes.status()).toBe(400);

    const twitterRes = await request.get(`/_next/image?url=${encodeURIComponent(`/t/${slug}/twitter-image`)}&w=1200&q=75`);
    expect(twitterRes.status()).toBe(400);

    const logoRes = await request.get(`/_next/image?url=${encodeURIComponent('/bracket-magic-banner-white.png')}&w=828&q=75`);
    expect(logoRes.status()).toBe(200);
  });

  test('framing restriction headers apply on editing and account routes', async ({ request }) => {
    for (const path of ['/', '/tournament/new', '/players', '/account']) {
      const res = await request.get(path, { maxRedirects: 0 });
      expect(res.headers()['content-security-policy']).toBe("frame-ancestors 'none'");
      expect(res.headers()['x-frame-options']).toBe('DENY');
    }
  });

  test('hides backup export and import controls on /t/* share paths while keeping them on /', async ({ page }) => {
    await resetApp(page);
    await createTournament(page, { name: 'Local Guest Bracket', format: 'Single Elimination', players: PLAYERS });

    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Export backup' }).first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Import backup' }).first()).toBeVisible();

    for (const sharePath of ['/t/missing', `/t/${randomSlug()}`]) {
      const response = await page.goto(sharePath);
      expect(response?.status()).toBe(404);
      await expect(page.getByRole('button', { name: 'Export backup' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Import backup' })).toHaveCount(0);
      await expect(page.locator('input[type="file"][accept=".json"]')).toHaveCount(0);
    }
  });
});

test.describe('Share API without a session', () => {
  test('answers 401', async ({ request }) => {
    expect((await request.get('/api/shares?tournamentId=abc')).status()).toBe(401);
    expect((await request.post('/api/shares', { data: { tournamentId: 'abc' } })).status()).toBe(401);
    expect((await request.delete('/api/shares', { data: { slug: randomSlug() } })).status()).toBe(401);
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
    const deletePaths: string[] = [];
    await page.route('**/api/shares**', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      expect(request.headers()['x-share-user']).toBe(E2E_USER.id);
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
        deletePaths.push(url.pathname);
        const { slug } = request.postDataJSON() as { slug: string };
        revoked.push(slug);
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
    expect(deletePaths).toEqual(['/api/shares']);
  });

  test('failed share revocation keeps the slug out of analytics telemetry while reporting UI failure', async ({
    page,
  }) => {
    const sentinelSlug = 'RevokeSentinelSlug0123';
    const leetlyticsSrc = 'https://leetlytics.com/js/leetlytics.js';
    const analyticsEvents: Array<{ url: string; body: string }> = [];

    // Stub an analytics script that wraps window.fetch and emits failure telemetry with the request pathname
    const fetchTelemetryStub = `
      (function () {
        var origFetch = window.fetch;
        window.fetch = function (input, init) {
          var urlStr = typeof input === 'string' ? input : (input && input.url) || '';
          return origFetch.apply(this, arguments).then(function (res) {
            if (!res.ok) {
              var parsed = new URL(urlStr, window.location.origin);
              var payload = JSON.stringify({ kind: 'fetch_error', path: parsed.pathname, status: res.status });
              navigator.sendBeacon('https://leetlytics.com/collect', payload);
            }
            return res;
          });
        };
      })();
    `;

    await page.route('https://leetlytics.com/**', async (route) => {
      const req = route.request();
      const url = req.url();
      if (url === leetlyticsSrc) {
        await route.fulfill({
          status: 200,
          contentType: 'application/javascript',
          body: fetchTelemetryStub,
        });
        return;
      }
      analyticsEvents.push({ url, body: req.postData() ?? '' });
      await route.fulfill({ status: 204, body: '' });
    });

    await mockSession(page);
    const sync = await mockSyncApi(page);
    const share = (tournamentId: string) => ({
      slug: sentinelSlug,
      tournamentId,
      createdAt: new Date().toISOString(),
      revokedAt: null,
    });
    const deleteUrls: string[] = [];

    await page.route('**/api/shares**', async (route) => {
      const req = route.request();
      if (req.method() === 'GET') {
        const tournamentId = new URL(req.url()).searchParams.get('tournamentId') ?? '';
        return route.fulfill({ json: { shares: [share(tournamentId)] } });
      }
      if (req.method() === 'DELETE') {
        deleteUrls.push(req.url());
        return route.fulfill({ status: 401, json: { error: 'unauthorized' } });
      }
      return route.fulfill({ status: 405 });
    });

    await page.reload();
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);

    const id = await createTournament(page, { name: 'Revoke Telemetry Cup', format: 'Single Elimination', players: PLAYERS });
    await expect.poll(() => sync.records.has(`tournaments/${id}`)).toBe(true);
    await expect(page.getByTestId('sync-status').first()).toHaveAttribute('data-status', 'synced');

    await openShareDialog(page);
    const link = page.getByTestId('share-link');
    await expect(link).toHaveCount(1);

    page.once('dialog', (dialog) => void dialog.accept());
    await link.getByRole('button', { name: 'Revoke' }).click();

    await expect(page.getByText("Couldn't revoke the link. Try again.")).toBeVisible();
    await expect(link).toHaveCount(1);
    await expect.poll(() => analyticsEvents.length).toBeGreaterThanOrEqual(1);

    expect(deleteUrls.length).toBe(1);
    expect(new URL(deleteUrls[0]).pathname).toBe('/api/shares');
    expect(deleteUrls[0]).not.toContain(sentinelSlug);
    for (const event of analyticsEvents) {
      expect(event.url).not.toContain(sentinelSlug);
      expect(event.body).not.toContain(sentinelSlug);
    }
  });

  test('drops stale share responses and binds requests when the session switches accounts', async ({ page }) => {
    const USER_B = { id: 'e2e-user-2', email: 'second@example.test' };
    const staleSlug = 'StaleAccountASlug01234';
    const userBSlug = 'ActiveAccountBSlug5678';

    await mockSession(page, E2E_USER);
    const syncA = await mockSyncApi(page, { userId: E2E_USER.id });

    let releaseAliceList!: () => void;
    const aliceListGate = new Promise<void>((resolve) => (releaseAliceList = resolve));
    const shareHeaders: string[] = [];

    await page.route('**/api/shares**', async (route) => {
      const req = route.request();
      const headerUser = req.headers()['x-share-user'] ?? '';
      shareHeaders.push(headerUser);
      const tournamentId = new URL(req.url()).searchParams.get('tournamentId') ?? '';
      if (req.method() === 'GET' && headerUser === E2E_USER.id) {
        await aliceListGate;
        return route
          .fulfill({
            json: {
              shares: [{ slug: staleSlug, tournamentId, createdAt: new Date().toISOString(), revokedAt: null }],
            },
          })
          .catch(() => {});
      }
      if (req.method() === 'GET' && headerUser === USER_B.id) {
        return route.fulfill({
          json: {
            shares: [{ slug: userBSlug, tournamentId, createdAt: new Date().toISOString(), revokedAt: null }],
          },
        });
      }
      return route.fulfill({ status: 403, json: { error: 'user-mismatch' } });
    });

    await page.reload();
    const id = await createTournament(page, { name: 'Shared ID Cup', format: 'Single Elimination', players: PLAYERS });
    await expect.poll(() => syncA.records.has(`tournaments/${id}`)).toBe(true);
    await expect(page.getByTestId('sync-status').first()).toHaveAttribute('data-status', 'synced');

    // Open share dialog as Account A while GET /api/shares is still in flight
    await openShareDialog(page);
    await expect(page.getByText('Loading links…')).toBeVisible();
    await expect.poll(() => shareHeaders).toContain(E2E_USER.id);

    // Switch session to Account B (who also has the same tournament ID synced in B's account)
    const aliceRecord = syncA.records.get(`tournaments/${id}`)!;
    const bobRecords = new Map([[`tournaments/${id}`, { ...aliceRecord }]]);
    await page.evaluate(
      ({ userA, userB }) => {
        const stored = localStorage.getItem(`bracket-maker-tournaments:${userA}`);
        if (stored) localStorage.setItem(`bracket-maker-tournaments:${userB}`, stored);
      },
      { userA: E2E_USER.id, userB: USER_B.id }
    );
    await mockSession(page, USER_B);
    await mockSyncApi(page, { userId: USER_B.id, records: bobRecords });
    const switchedSession = page.waitForResponse(
      (res) => res.url().includes('/api/auth/get-session') && res.status() === 200
    );
    await page.evaluate(() => {
      window.dispatchEvent(
        new StorageEvent('storage', {
          key: 'better-auth.message',
          newValue: JSON.stringify({ event: 'session', data: { trigger: 'getSession' }, clientId: 'other-tab' }),
        })
      );
    });
    await switchedSession;

    // Release Account A's stale response after the switch
    releaseAliceList();

    // Account B sees only B's link (never A's stale link)
    const linkInput = page.getByTestId('share-link').getByRole('textbox', { name: 'Share link' });
    await expect(linkInput).toHaveCount(1, { timeout: 10_000 });
    await expect(linkInput).toHaveValue(new RegExp(`/t/${userBSlug}$`));
    await expect(page.getByTestId('share-links')).not.toContainText(staleSlug);
    expect(shareHeaders).toContain(USER_B.id);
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
