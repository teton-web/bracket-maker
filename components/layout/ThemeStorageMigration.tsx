'use client';

import { useEffect } from 'react';
import { migrateStoredTheme } from '@/lib/theme';

/**
 * Moves a theme preference saved under the legacy `theme` key to
 * `bracket-maker-theme` on every page load. It only moves the stored value:
 * THEME_INIT_SCRIPT (app/layout.tsx) and useTheme already read the legacy key
 * when the new one is empty, so the applied theme is the same before and after.
 */
export function ThemeStorageMigration() {
  useEffect(() => {
    try {
      migrateStoredTheme(window.localStorage);
    } catch (error) {
      console.error(error);
    }
  }, []);

  return null;
}
