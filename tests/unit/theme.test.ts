import { describe, expect, test } from 'bun:test';
import {
  DARK_SCHEME_QUERY,
  DEFAULT_THEME,
  LEGACY_THEME_STORAGE_KEY,
  THEME_INIT_SCRIPT,
  THEME_OPTIONS,
  THEME_STORAGE_KEY,
  applyResolvedTheme,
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

// WCP bm-theme-toggle: the header toggle and the no-flash inline script

function fakeRoot(initial: string[] = []) {
  const classes = new Set(initial);
  return {
    classes,
    classList: {
      add: (token: string) => {
        classes.add(token);
      },
      remove: (...tokens: string[]) => {
        tokens.forEach((token) => classes.delete(token));
      },
    },
    style: { colorScheme: '' },
  };
}

interface ScriptEnv {
  stored?: Record<string, string>;
  prefersDark?: boolean;
  storageThrows?: boolean;
  noMatchMedia?: boolean;
}

/** Run THEME_INIT_SCRIPT the way the browser does, against fake globals. */
function runInitScript({ stored = {}, prefersDark = false, storageThrows = false, noMatchMedia = false }: ScriptEnv) {
  // The server renders <html class="h-full dark">
  const root = fakeRoot(['h-full', 'dark']);
  const writes: string[] = [];
  const queries: string[] = [];
  const localStorage = {
    getItem: (key: string) => {
      if (storageThrows) throw new Error('SecurityError');
      return stored[key] ?? null;
    },
    setItem: (key: string) => writes.push(key),
    removeItem: (key: string) => writes.push(key),
  };
  const window = noMatchMedia
    ? {}
    : {
        matchMedia: (query: string) => {
          queries.push(query);
          return { matches: prefersDark };
        },
      };
  new Function('document', 'localStorage', 'window', THEME_INIT_SCRIPT)({ documentElement: root }, localStorage, window);
  return { root, writes, queries };
}

describe('THEME_INIT_SCRIPT', () => {
  const currentValues = [null, 'light', 'dark', 'system', '"dark"', '"light"', 'garbage', ''];
  const legacyValues = [null, 'light', 'dark', '"dark"', '"system"', 'retro'];

  test('agrees with planThemeMigration and resolveTheme for every stored combination', () => {
    for (const current of currentValues) {
      for (const legacy of legacyValues) {
        for (const prefersDark of [true, false]) {
          const stored: Record<string, string> = {};
          if (current !== null) stored[THEME_STORAGE_KEY] = current;
          if (legacy !== null) stored[LEGACY_THEME_STORAGE_KEY] = legacy;
          const expected = resolveTheme(planThemeMigration(current, legacy).theme, prefersDark);
          const { root } = runInitScript({ stored, prefersDark });
          const resolved = root.classes.has('dark') ? 'dark' : root.classes.has('light') ? 'light' : null;
          expect({ current, legacy, prefersDark, resolved }).toEqual({ current, legacy, prefersDark, resolved: expected });
          expect(root.classes.has('light') && root.classes.has('dark')).toBe(false);
          expect(root.style.colorScheme).toBe(expected);
        }
      }
    }
  });

  test('keeps the other <html> classes and only reads storage', () => {
    const { root, writes } = runInitScript({ stored: { [LEGACY_THEME_STORAGE_KEY]: '"light"' } });
    expect([...root.classes].sort()).toEqual(['h-full', 'light']);
    expect(writes).toEqual([]);
  });

  test('queries the same media query as useTheme', () => {
    const { queries } = runInitScript({ stored: { [THEME_STORAGE_KEY]: 'system' }, prefersDark: true });
    expect(queries).toEqual([DARK_SCHEME_QUERY]);
  });

  test('falls back to the system theme when storage is blocked', () => {
    expect(runInitScript({ storageThrows: true, prefersDark: true }).root.classes.has('dark')).toBe(true);
    expect(runInitScript({ storageThrows: true, prefersDark: false }).root.classes.has('light')).toBe(true);
  });

  test('treats a browser without matchMedia as light for the system theme', () => {
    const { root } = runInitScript({ noMatchMedia: true });
    expect(root.classes.has('light')).toBe(true);
    expect(root.classes.has('dark')).toBe(false);
  });
});

describe('applyResolvedTheme', () => {
  test('swaps light and dark and sets color-scheme', () => {
    const root = fakeRoot(['h-full', 'dark']);
    applyResolvedTheme(root, 'light');
    expect([...root.classes].sort()).toEqual(['h-full', 'light']);
    expect(root.style.colorScheme).toBe('light');
    applyResolvedTheme(root, 'dark');
    expect([...root.classes].sort()).toEqual(['dark', 'h-full']);
    expect(root.style.colorScheme).toBe('dark');
  });
});

describe('THEME_OPTIONS', () => {
  test('offers each theme once with a label', () => {
    expect(THEME_OPTIONS.map((option) => option.value)).toEqual(['light', 'dark', 'system']);
    expect(THEME_OPTIONS.every((option) => isTheme(option.value) && option.label.length > 0)).toBe(true);
  });
});
