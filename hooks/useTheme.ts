'use client';

import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import { useHydrated } from './useHydrated';
import {
  DEFAULT_THEME,
  LEGACY_THEME_STORAGE_KEY,
  THEME_STORAGE_KEY,
  migrateStoredTheme,
  planThemeMigration,
  resolveTheme,
  type ResolvedTheme,
  type Theme,
} from '@/lib/theme';

const DARK_SCHEME_QUERY = '(prefers-color-scheme: dark)';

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

// Read without writing; the legacy key is migrated in an effect
function readInitialTheme(): Theme {
  if (typeof window === 'undefined') return DEFAULT_THEME;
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

export function useTheme() {
  const [theme, setThemeState] = useState<Theme>(readInitialTheme);
  const hydrated = useHydrated();
  const prefersDark = useSyncExternalStore(subscribeToSystemTheme, systemPrefersDark, serverPrefersDark);
  // 'light' until hydrated, so the first client render matches the server
  const resolvedTheme: ResolvedTheme = hydrated ? resolveTheme(theme, prefersDark) : 'light';

  useEffect(() => {
    try {
      migrateStoredTheme(window.localStorage);
    } catch (error) {
      console.error(error);
    }
  }, []);

  useEffect(() => {
    const root = window.document.documentElement;
    root.classList.remove('light', 'dark');
    // Query the media directly: during hydration `prefersDark` is still the server value
    root.classList.add(resolveTheme(theme, systemPrefersDark()));
  }, [theme, prefersDark]);

  const setTheme = useCallback((newTheme: Theme) => {
    setThemeState(newTheme);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, newTheme);
    } catch (error) {
      console.error(error);
    }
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
