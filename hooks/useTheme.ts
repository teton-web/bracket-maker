'use client';

import { useCallback, useLayoutEffect, useSyncExternalStore } from 'react';
import { useHydrated } from './useHydrated';
import {
  DARK_SCHEME_QUERY,
  DEFAULT_THEME,
  LEGACY_THEME_STORAGE_KEY,
  THEME_STORAGE_KEY,
  applyResolvedTheme,
  planThemeMigration,
  resolveTheme,
  type ResolvedTheme,
  type Theme,
} from '@/lib/theme';

function subscribeToSystemTheme(onChange: () => void) {
  const mediaQuery = window.matchMedia(DARK_SCHEME_QUERY);
  mediaQuery.addEventListener('change', onChange);
  return () => mediaQuery.removeEventListener('change', onChange);
}

function systemPrefersDark() {
  return window.matchMedia(DARK_SCHEME_QUERY).matches;
}

function serverPrefersDark() {
  return false;
}

// One preference shared by every useTheme caller (header toggles, toaster) and other tabs
const listeners = new Set<() => void>();
// Holds the choice when localStorage refuses the write (private mode, quota)
let unsavedTheme: Theme | null = null;

// Read without writing; ThemeStorageMigration in the root layout moves the legacy key
function readTheme(): Theme {
  if (unsavedTheme) return unsavedTheme;
  try {
    return planThemeMigration(
      window.localStorage.getItem(THEME_STORAGE_KEY),
      window.localStorage.getItem(LEGACY_THEME_STORAGE_KEY)
    ).theme;
  } catch (error) {
    console.error(error);
    return DEFAULT_THEME;
  }
}

function readServerTheme(): Theme {
  return DEFAULT_THEME;
}

function subscribeToTheme(onChange: () => void) {
  listeners.add(onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === THEME_STORAGE_KEY || event.key === LEGACY_THEME_STORAGE_KEY) {
      onChange();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(onChange);
    window.removeEventListener('storage', onStorage);
  };
}

function writeTheme(theme: Theme) {
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, theme);
    unsavedTheme = null;
  } catch (error) {
    console.error(error);
    unsavedTheme = theme;
  }
  listeners.forEach((listener) => listener());
}

/**
 * The theme preference ('light' | 'dark' | 'system') and the theme it resolves to.
 * The <html> class is set before first paint by THEME_INIT_SCRIPT in app/layout.tsx
 * with the same rules; this hook keeps it current when the preference or the
 * system scheme changes.
 */
export function useTheme() {
  // The server snapshot during hydration, so the toggle's first render matches the server HTML
  const theme = useSyncExternalStore(subscribeToTheme, readTheme, readServerTheme);
  const hydrated = useHydrated();
  const prefersDark = useSyncExternalStore(subscribeToSystemTheme, systemPrefersDark, serverPrefersDark);
  // 'light' until hydrated, so the first client render matches the server
  const resolvedTheme: ResolvedTheme = hydrated ? resolveTheme(theme, prefersDark) : 'light';

  // Layout effect: runs before paint. It reads storage and the media query directly
  // instead of `theme` / `prefersDark`, which hold server values during hydration.
  // It also restores the class after React's dev Strict Mode remount resets <html>.
  useLayoutEffect(() => {
    applyResolvedTheme(window.document.documentElement, resolveTheme(readTheme(), systemPrefersDark()));
  }, [theme, prefersDark]);

  const setTheme = useCallback((newTheme: Theme) => {
    writeTheme(newTheme);
  }, []);

  const toggleTheme = () => {
    if (theme === 'light') {
      setTheme('dark');
    } else if (theme === 'dark') {
      setTheme('light');
    } else {
      // If system, toggle to opposite of current resolved theme
      setTheme(resolvedTheme === 'dark' ? 'light' : 'dark');
    }
  };

  return {
    theme,
    resolvedTheme,
    setTheme,
    toggleTheme,
  };
}
