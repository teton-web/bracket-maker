import { expect, test, type Page } from '@playwright/test';
import { resetApp } from '../fixtures/test-utils';

// WCP bm-3: a theme preference saved under the legacy `theme` key moves to bracket-maker-theme on page load.
// WCP bm-theme-toggle: the header light / dark / system toggle sets the <html> class, persists it, and the
// inline script in app/layout.tsx applies it before the app hydrates.
// The keep/ignore and resolve rules are unit-tested in tests/unit/theme.test.ts.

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

/**
 * The theme radio group. From md up it is in the header bar; on phones (the Mobile Chrome
 * and Mobile Safari projects) it is in the mobile menu, which starts closed and closes on
 * every reload, so open the menu first when the group isn't showing.
 */
async function themeToggle(page: Page) {
  const group = page.getByRole('group', { name: 'Theme' });
  const menuButton = page.getByRole('button', { name: 'Toggle menu' });
  // Hidden elements aren't matched by role, so this waits for whichever the layout shows
  await expect(group.or(menuButton).first()).toBeVisible();
  if (!(await group.isVisible())) {
    await menuButton.click();
    await expect(group).toBeVisible();
  }
  return group;
}

/** Click an option the way a user does: the visible icon label over the visually hidden radio. */
async function chooseTheme(page: Page, name: 'Light' | 'Dark' | 'System') {
  const toggle = await themeToggle(page);
  await toggle.getByTitle(`${name} theme`).click();
  await expect(toggle.getByRole('radio', { name })).toBeChecked();
}

async function expectHtmlTheme(page: Page, theme: 'light' | 'dark') {
  const html = page.locator('html');
  await expect(html).toHaveClass(new RegExp(`\\b${theme}\\b`));
  await expect(html).not.toHaveClass(new RegExp(`\\b${theme === 'light' ? 'dark' : 'light'}\\b`));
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
    // The migrated preference is applied
    await expectHtmlTheme(page, 'light');
  });

  test('migrates on any page, not just the dashboard', async ({ page }) => {
    await seedLegacyThemeOn(page, '/stats', 'dark');
    await page.goto('/stats');
    await expect.poll(() => storedThemes(page)).toEqual({ current: 'dark', legacy: null });
    await expectHtmlTheme(page, 'dark');
  });
});

test.describe('Theme toggle', () => {
  test('changes the html class and persists across reload', async ({ page }) => {
    const toggle = await themeToggle(page);
    await expect(toggle).toBeVisible();

    await chooseTheme(page, 'Dark');
    await expectHtmlTheme(page, 'dark');
    await expect.poll(() => storedThemes(page)).toEqual({ current: 'dark', legacy: null });
    await page.reload();
    await expectHtmlTheme(page, 'dark');
    await expect((await themeToggle(page)).getByRole('radio', { name: 'Dark' })).toBeChecked();

    await chooseTheme(page, 'Light');
    await expectHtmlTheme(page, 'light');
    await page.reload();
    await expectHtmlTheme(page, 'light');
    await expect((await themeToggle(page)).getByRole('radio', { name: 'Light' })).toBeChecked();
  });

  test('System follows the operating system scheme', async ({ page }) => {
    // System is the default; pick another theme first so choosing System is a change
    await chooseTheme(page, 'Light');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expectHtmlTheme(page, 'light');
    await chooseTheme(page, 'System');
    await expectHtmlTheme(page, 'dark');
    await page.emulateMedia({ colorScheme: 'light' });
    await expectHtmlTheme(page, 'light');
    await expect.poll(() => storedThemes(page)).toEqual({ current: 'system', legacy: null });
  });

  test('is usable from the keyboard', async ({ page }) => {
    const toggle = await themeToggle(page);
    await chooseTheme(page, 'Light');
    await toggle.getByRole('radio', { name: 'Light' }).focus();
    await page.keyboard.press('ArrowRight');
    await expect(toggle.getByRole('radio', { name: 'Dark' })).toBeChecked();
    await expect(toggle.getByRole('radio', { name: 'Dark' })).toBeFocused();
    await expectHtmlTheme(page, 'dark');
  });

  for (const [saved, osScheme] of [
    ['light', 'dark'],
    ['dark', 'light'],
  ] as const) {
    test(`applies a saved ${saved} theme before the app's JavaScript runs`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: osScheme });
      await page.evaluate(([key, value]) => localStorage.setItem(key, value), [THEME_KEY, saved] as const);
      // With every bundle blocked React never hydrates, so only the inline <head> script can set the class
      await page.route('**/_next/static/**/*.js', (route) => route.abort());
      await page.reload();
      await expectHtmlTheme(page, saved);
    });
  }
});
