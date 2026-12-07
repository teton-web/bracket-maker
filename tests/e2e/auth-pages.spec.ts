import { expect, test } from '@playwright/test';

test.describe('Auth pages', () => {
  test('home header offers Sign in and the guest dashboard still renders', async ({ page }) => {
    await page.goto('/');
    await expect(page.getByRole('link', { name: 'Sign in' }).first()).toBeVisible();
    await expect(page.getByText('No tournaments yet')).toBeVisible();
  });

  test('sign-in form renders', async ({ page }) => {
    await page.goto('/auth/sign-in');
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByLabel('Email')).toBeVisible();
    await expect(page.getByLabel('Password')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Sign in' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Forgot password?' })).toBeVisible();
  });

  test('sign-up form renders', async ({ page }) => {
    await page.goto('/auth/sign-up');
    await expect(page.getByRole('heading', { name: 'Create account' })).toBeVisible();
    await expect(page.getByLabel('Name')).toBeVisible();
    await expect(page.getByLabel('Email')).toBeVisible();
    await expect(page.getByLabel('Password')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Create account' })).toBeVisible();
  });

  test('verify-email form renders a 6-digit code field', async ({ page }) => {
    await page.goto('/auth/verify-email');
    await expect(page.getByRole('heading', { name: 'Verify email' })).toBeVisible();
    await expect(page.getByLabel('6-digit code')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Resend code' })).toBeVisible();
  });

  test('forgot-password form renders', async ({ page }) => {
    await page.goto('/auth/forgot-password');
    await expect(page.getByRole('heading', { name: 'Forgot password' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send reset code' })).toBeVisible();
  });

  test('reset-password form renders', async ({ page }) => {
    await page.goto('/auth/reset-password');
    await expect(page.getByRole('heading', { name: 'Reset password' })).toBeVisible();
    await expect(page.getByLabel('New password')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Reset password' })).toBeVisible();
  });

  test('signed-out /account redirects to sign-in', async ({ page }) => {
    await page.goto('/account');
    await expect(page).toHaveURL(/\/auth\/sign-in/);
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
  });

  test('direct and client-side visits to auth and account routes run without active analytics trackers', async ({
    page,
    request,
  }) => {
    const leetlyticsSrc = 'https://leetlytics.com/js/leetlytics.js';
    const workspaceKey = 'wk_admin_N150Fa3u0Lvpd_d-5OI-U-yjUNQ4UbZ_';
    const leetlyticsRequests: string[] = [];
    const documentNavigations: string[] = [];

    const trackerStub = `
      (function () {
        var send = function (kind, path) {
          fetch('https://leetlytics.com/collect?kind=' + encodeURIComponent(kind) + '&path=' + encodeURIComponent(path)).catch(function () {});
        };
        send('load', window.location.pathname);
        var origPush = window.history.pushState;
        window.history.pushState = function () {
          var res = origPush.apply(this, arguments);
          send('pushState', window.location.pathname);
          return res;
        };
        window.addEventListener('pagehide', function () {
          navigator.sendBeacon('https://leetlytics.com/beacon?path=' + encodeURIComponent(window.location.pathname));
        });
      })();
    `;

    await page.route('https://leetlytics.com/**', async (route) => {
      const url = route.request().url();
      leetlyticsRequests.push(url);
      if (url === leetlyticsSrc) {
        await route.fulfill({ status: 200, contentType: 'application/javascript', body: trackerStub });
        return;
      }
      await route.fulfill({ status: 204, body: '' });
    });

    page.on('response', (res) => {
      if (res.request().isNavigationRequest()) {
        documentNavigations.push(new URL(res.url()).pathname);
      }
    });

    // 1. Direct visits to every credential screen and /account omit analytics scripts
    for (const authPath of [
      '/auth/sign-in',
      '/auth/sign-up',
      '/auth/forgot-password',
      '/auth/reset-password',
      '/auth/verify-email',
      '/account',
    ]) {
      const doc = await request.get(authPath);
      const html = await doc.text();
      expect(html).not.toContain(workspaceKey);
      expect(html).not.toContain('leetlytics.com/js/leetlytics.js');

      await page.goto(authPath);
      await page.waitForLoadState('networkidle');
      await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(0);
      await expect(page.locator('[data-workspace-key]')).toHaveCount(0);
      const vaq = await page.evaluate(() => (window as unknown as { vaq?: unknown[] }).vaq ?? null);
      expect(vaq).toBeNull();
    }
    expect(leetlyticsRequests).toEqual([]);

    // 2. Client-side navigation from tracked / via header Sign in link forces a clean document load
    await page.goto('/');
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    await expect.poll(() => leetlyticsRequests).toContain(leetlyticsSrc);

    documentNavigations.length = 0;
    const signInNav = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === '/auth/sign-in'
    );
    await page.getByRole('link', { name: 'Sign in' }).first().click();
    await signInNav;
    await page.waitForURL((url) => url.pathname === '/auth/sign-in', { waitUntil: 'domcontentloaded' });
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(0);
    await expect(page.locator('[data-workspace-key]')).toHaveCount(0);
    expect(documentNavigations).toContain('/auth/sign-in');

    // 3. Programmatic pushState from tracked / to /auth/reset-password forces a clean document load
    await page.goto('/');
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(1);
    documentNavigations.length = 0;
    const resetNav = page.waitForResponse(
      (res) => res.request().isNavigationRequest() && new URL(res.url()).pathname === '/auth/reset-password'
    );
    await page.evaluate(() => {
      window.history.pushState(null, '', '/auth/reset-password');
    });
    await resetNav;
    await page.waitForURL((url) => url.pathname === '/auth/reset-password', { waitUntil: 'domcontentloaded' });
    await expect(page.locator(`script[src="${leetlyticsSrc}"]`)).toHaveCount(0);
    await expect(page.locator('[data-workspace-key]')).toHaveCount(0);

    for (const reqUrl of leetlyticsRequests) {
      expect(reqUrl).not.toMatch(/path=(?:%2F|\/)(?:auth|account)(?:%2F|\/|$|&)/i);
    }
  });
});
