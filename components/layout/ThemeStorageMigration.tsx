'use client';

import { useEffect } from 'react';
import { migrateStoredTheme } from '@/lib/theme';

/**
 * Moves a theme preference saved under the legacy `theme` key to
 * `bracket-maker-theme` on every page load. It only keeps the setting: the app
 * renders dark (app/layout.tsx) and has no theme toggle, so nothing is applied.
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
