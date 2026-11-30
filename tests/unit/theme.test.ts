import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_THEME,
  LEGACY_THEME_STORAGE_KEY,
  THEME_STORAGE_KEY,
  isTheme,
  migrateStoredTheme,
  parseStoredTheme,
  planThemeMigration,
  resolveTheme,
  type ThemeStorage,
} from '@/lib/theme';

// WCP bm-3: the theme preference uses bracket-maker-theme and keeps a setting saved under the legacy `theme` key

function memoryStorage(initial: Record<string, string> = {}): ThemeStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(initial));
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
    removeItem: (key) => {
      data.delete(key);
    },
  };
}

describe('theme storage keys', () => {
  test('the preference key matches the other bracket-maker-* keys', () => {
    expect(THEME_STORAGE_KEY).toBe('bracket-maker-theme');
    expect(LEGACY_THEME_STORAGE_KEY).toBe('theme');
    expect(DEFAULT_THEME).toBe('system');
  });
});

describe('parseStoredTheme', () => {
  test('accepts plain and JSON-encoded themes', () => {
    expect(parseStoredTheme('light')).toBe('light');
    expect(parseStoredTheme('dark')).toBe('dark');
    expect(parseStoredTheme('system')).toBe('system');
    // useLocalStorage stored values with JSON.stringify
    expect(parseStoredTheme('"dark"')).toBe('dark');
    expect(parseStoredTheme('"system"')).toBe('system');
  });

  test('rejects missing and unknown values', () => {
    expect(parseStoredTheme(null)).toBeNull();
    expect(parseStoredTheme('')).toBeNull();
    expect(parseStoredTheme('blue')).toBeNull();
    expect(parseStoredTheme('"blue"')).toBeNull();
    expect(parseStoredTheme('Dark')).toBeNull();
    expect(parseStoredTheme('{"theme":"dark"}')).toBeNull();
    expect(parseStoredTheme('1')).toBeNull();
    expect(isTheme(undefined)).toBe(false);
  });
});

describe('planThemeMigration', () => {
  test('uses the current key and leaves the legacy key alone', () => {
    expect(planThemeMigration('light', '"dark"')).toEqual({ theme: 'light', write: null, removeLegacy: false });
    expect(planThemeMigration('dark', null)).toEqual({ theme: 'dark', write: null, removeLegacy: false });
  });

  test('moves a valid legacy value when the current key is missing', () => {
    expect(planThemeMigration(null, '"dark"')).toEqual({ theme: 'dark', write: 'dark', removeLegacy: true });
    expect(planThemeMigration(null, 'light')).toEqual({ theme: 'light', write: 'light', removeLegacy: true });
    expect(planThemeMigration(null, '"system"')).toEqual({ theme: 'system', write: 'system', removeLegacy: true });
  });

  test('replaces an unreadable current value with a valid legacy value', () => {
    expect(planThemeMigration('garbage', '"light"')).toEqual({ theme: 'light', write: 'light', removeLegacy: true });
  });

  test('falls back to the default without touching an unknown legacy value', () => {
    expect(planThemeMigration(null, null)).toEqual({ theme: 'system', write: null, removeLegacy: false });
    expect(planThemeMigration(null, 'solarized')).toEqual({ theme: 'system', write: null, removeLegacy: false });
    expect(planThemeMigration('garbage', null)).toEqual({ theme: 'system', write: null, removeLegacy: false });
  });
});

describe('migrateStoredTheme', () => {
  test('writes the legacy value to bracket-maker-theme and removes `theme`', () => {
    const storage = memoryStorage({ theme: '"dark"' });
    expect(migrateStoredTheme(storage)).toBe('dark');
    expect(storage.data.get('bracket-maker-theme')).toBe('dark');
    expect(storage.data.has('theme')).toBe(false);
  });

  test('is idempotent once migrated', () => {
    const storage = memoryStorage({ theme: '"light"' });
    migrateStoredTheme(storage);
    expect(migrateStoredTheme(storage)).toBe('light');
    expect(Object.fromEntries(storage.data)).toEqual({ 'bracket-maker-theme': 'light' });
  });

  test('keeps an existing preference and an unrelated legacy value', () => {
    const storage = memoryStorage({ 'bracket-maker-theme': 'light', theme: '"dark"' });
    expect(migrateStoredTheme(storage)).toBe('light');
    expect(Object.fromEntries(storage.data)).toEqual({ 'bracket-maker-theme': 'light', theme: '"dark"' });
  });

  test('writes nothing when there is no saved preference', () => {
    const storage = memoryStorage({ theme: 'retro' });
    expect(migrateStoredTheme(storage)).toBe('system');
    expect(Object.fromEntries(storage.data)).toEqual({ theme: 'retro' });
  });
});

describe('resolveTheme', () => {
  test('follows the system only for the system preference', () => {
    expect(resolveTheme('system', true)).toBe('dark');
    expect(resolveTheme('system', false)).toBe('light');
    expect(resolveTheme('light', true)).toBe('light');
    expect(resolveTheme('dark', false)).toBe('dark');
  });
});
