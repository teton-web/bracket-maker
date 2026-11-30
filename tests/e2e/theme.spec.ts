import { expect, test, type Page } from '@playwright/test';
import { resetApp } from '../fixtures/test-utils';

// WCP bm-3: a theme preference saved under the legacy `theme` key moves to bracket-maker-theme on page load.
// The keep/ignore rules are unit-tested in tests/unit/theme.test.ts; this checks the app shell runs the migration.

const THEME_KEY = 'bracket-maker-theme';
const LEGACY_THEME_KEY = 'theme';

function storedThemes(page: Page) {
  return page.evaluate(
    ([key, legacyKey]) => ({ current: localStorage.getItem(key), legacy: localStorage.getItem(legacyKey) }),
    [THEME_KEY, LEGACY_THEME_KEY] as const
  );
}

/**
 * Save a legacy value before the app's scripts run on the next document at `path`, once,
 * so that document has to migrate it (an earlier page can't do it first).
 */
async function seedLegacyThemeOn(page: Page, path: string, value: string) {
  await page.addInitScript(
    ([key, raw, target]) => {
      if (location.pathname !== target || sessionStorage.getItem('e2e-legacy-theme-seeded')) return;
      sessionStorage.setItem('e2e-legacy-theme-seeded', '1');
      localStorage.setItem(key, raw);
    },
    [LEGACY_THEME_KEY, value, path] as const
  );
}

test.beforeEach(async ({ page }) => {
  await resetApp(page);
});

test.describe('Theme preference storage', () => {
  test('moves a legacy preference to bracket-maker-theme', async ({ page }) => {
    // useLocalStorage wrote the legacy value JSON-encoded
    await seedLegacyThemeOn(page, '/', '"light"');
    await page.reload();
    await expect.poll(() => storedThemes(page)).toEqual({ current: 'light', legacy: null });
    // The app still renders dark: there is no theme toggle to apply the preference
    await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  });

  test('migrates on any page, not just the dashboard', async ({ page }) => {
    await seedLegacyThemeOn(page, '/stats', 'dark');
    await page.goto('/stats');
    await expect.poll(() => storedThemes(page)).toEqual({ current: 'dark', legacy: null });
  });
});
