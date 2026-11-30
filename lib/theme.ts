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

/** The header toggle's choices, in display order. */
export const THEME_OPTIONS: ReadonlyArray<{ value: Theme; label: string }> = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' },
];

export const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

export interface ThemeRoot {
  classList: { add(token: string): void; remove(...tokens: string[]): void };
  style: { colorScheme: string };
}

/** Put the resolved theme on <html> (document.documentElement in the app). */
export function applyResolvedTheme(root: ThemeRoot, resolved: ResolvedTheme): void {
  root.classList.remove('light', 'dark');
  root.classList.add(resolved);
  root.style.colorScheme = resolved;
}

/**
 * Inline script for the root layout's <head>. It runs while the HTML is parsed,
 * before first paint, and puts the same class on <html> that useTheme applies
 * after hydration: planThemeMigration's choice (the current key, else a valid
 * legacy value, else DEFAULT_THEME) resolved against prefers-color-scheme.
 * It only reads storage; ThemeStorageMigration writes the legacy move.
 * ES5 with no imports, because it runs before any bundle. tests/unit/theme.test.ts
 * runs it against planThemeMigration and resolveTheme.
 */
export const THEME_INIT_SCRIPT = [
  '(function(){',
  'var d=document.documentElement;',
  'function p(r){',
  'if(r===null)return null;',
  'if(r==="light"||r==="dark"||r==="system")return r;',
  'try{var v=JSON.parse(r);return v==="light"||v==="dark"||v==="system"?v:null}catch(e){return null}',
  '}',
  'var t=null;',
  `try{t=p(localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}))||p(localStorage.getItem(${JSON.stringify(LEGACY_THEME_STORAGE_KEY)}))}catch(e){}`,
  `t=t||${JSON.stringify(DEFAULT_THEME)};`,
  `var r=t==="system"?(window.matchMedia&&window.matchMedia(${JSON.stringify(DARK_SCHEME_QUERY)}).matches?"dark":"light"):t;`,
  'd.classList.remove("light","dark");',
  'd.classList.add(r);',
  'd.style.colorScheme=r;',
  '})()',
].join('');
