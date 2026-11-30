'use client';

import { Toaster } from 'sonner';
import { useTheme } from '@/hooks/useTheme';

/** Toasts follow the app theme from the header toggle rather than the OS scheme. */
export function ThemedToaster() {
  const { resolvedTheme } = useTheme();
  return <Toaster theme={resolvedTheme} richColors />;
}
