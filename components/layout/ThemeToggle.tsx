'use client';

import { useId } from 'react';
import { useTheme } from '@/hooks/useTheme';
import { THEME_OPTIONS, type Theme } from '@/lib/theme';
import { cn } from '@/lib/utils';

function ThemeIcon({ theme }: { theme: Theme }) {
  const common = {
    className: 'h-4 w-4',
    fill: 'none',
    stroke: 'currentColor',
    viewBox: '0 0 24 24',
    strokeWidth: 2,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true,
  };
  if (theme === 'light') {
    return (
      <svg {...common}>
        <path d="M12 3v1m0 16v1m9-9h-1M4 12H3m15.364 6.364l-.707-.707M6.343 6.343l-.707-.707m12.728 0l-.707.707M6.343 17.657l-.707.707M16 12a4 4 0 11-8 0 4 4 0 018 0z" />
      </svg>
    );
  }
  if (theme === 'dark') {
    return (
      <svg {...common}>
        <path d="M20.354 15.354A9 9 0 018.646 3.646 9.003 9.003 0 0012 21a9.003 9.003 0 008.354-5.646z" />
      </svg>
    );
  }
  return (
    <svg {...common}>
      <path d="M9.75 17L9 20l-1 1h8l-1-1-.75-3M3 13h18M5 17h14a2 2 0 002-2V5a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
    </svg>
  );
}

/**
 * Light / dark / system choice as a native radio group: Tab reaches the selected
 * option and the arrow keys move between options, with each option labelled.
 */
export function ThemeToggle({ className }: { className?: string }) {
  const { theme, setTheme } = useTheme();
  const name = useId();

  return (
    <fieldset
      data-testid="theme-toggle"
      className={cn(
        'flex items-center gap-0.5 rounded-lg border border-[var(--border-dim)] bg-[var(--bg-card)] p-0.5',
        className
      )}
    >
      <legend className="sr-only">Theme</legend>
      {THEME_OPTIONS.map((option) => (
        <label key={option.value} className="relative cursor-pointer" title={`${option.label} theme`}>
          <input
            type="radio"
            name={name}
            value={option.value}
            checked={theme === option.value}
            onChange={() => setTheme(option.value)}
            className="peer sr-only"
          />
          <span
            aria-hidden="true"
            className={cn(
              'flex h-8 w-8 items-center justify-center rounded-md text-[var(--text-muted)] transition-colors',
              'hover:text-[var(--text-primary)]',
              'peer-checked:bg-[var(--bg-elevated)] peer-checked:text-[var(--neon-cyan)]',
              'peer-focus-visible:ring-2 peer-focus-visible:ring-[var(--neon-cyan)]'
            )}
          >
            <ThemeIcon theme={option.value} />
          </span>
          <span className="sr-only">{option.label}</span>
        </label>
      ))}
    </fieldset>
  );
}
