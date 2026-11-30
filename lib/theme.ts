/**
 * Theme preference storage.
 *
 * The preference lives under `bracket-maker-theme`, next to the other
 * `bracket-maker-*` keys, as the plain string "light", "dark" or "system".
 * Earlier builds wrote it to `theme` through useLocalStorage (JSON-encoded,
 * e.g. "\"dark\""). A valid legacy value is moved to the new key once.
 */

export type Theme = 'light' | 'dark' | 'system';
export type ResolvedTheme = 'light' | 'dark';

export const THEME_STORAGE_KEY = 'bracket-maker-theme';
export const LEGACY_THEME_STORAGE_KEY = 'theme';
export const DEFAULT_THEME: Theme = 'system';

export function isTheme(value: unknown): value is Theme {
  return value === 'light' || value === 'dark' || value === 'system';
}

/**
 * Read a stored theme value. Accepts the plain string and the JSON-encoded
 * form that useLocalStorage wrote. Anything else is not a theme.
 */
export function parseStoredTheme(raw: string | null): Theme | null {
  if (raw === null) return null;
  if (isTheme(raw)) return raw;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isTheme(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export interface ThemeMigration {
  /** The preference to use */
  theme: Theme;
  /** Value to write under THEME_STORAGE_KEY, or null to leave storage as is */
  write: Theme | null;
  /** Whether to remove the legacy `theme` key */
  removeLegacy: boolean;
}

/**
 * Decide the theme preference from the raw values under the current and the
 * legacy key. When the current key holds no valid theme and the legacy key
 * does, the legacy value moves to the current key. Pure: callers do the I/O.
 */
export function planThemeMigration(current: string | null, legacy: string | null): ThemeMigration {
  const currentTheme = parseStoredTheme(current);
  if (currentTheme) return { theme: currentTheme, write: null, removeLegacy: false };

  const legacyTheme = parseStoredTheme(legacy);
  if (legacyTheme) return { theme: legacyTheme, write: legacyTheme, removeLegacy: true };

  // Leave an unrecognised legacy value alone: `theme` is a generic key name
  return { theme: DEFAULT_THEME, write: null, removeLegacy: false };
}

export interface ThemeStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Apply planThemeMigration to a storage (window.localStorage in the app). */
export function migrateStoredTheme(storage: ThemeStorage): Theme {
  const plan = planThemeMigration(
    storage.getItem(THEME_STORAGE_KEY),
    storage.getItem(LEGACY_THEME_STORAGE_KEY)
  );
  if (plan.write) storage.setItem(THEME_STORAGE_KEY, plan.write);
  if (plan.removeLegacy) storage.removeItem(LEGACY_THEME_STORAGE_KEY);
  return plan.theme;
}

export function resolveTheme(theme: Theme, systemPrefersDark: boolean): ResolvedTheme {
  if (theme === 'system') return systemPrefersDark ? 'dark' : 'light';
  return theme;
}
