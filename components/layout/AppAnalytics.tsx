'use client';

import { useCallback, useEffect, useRef } from 'react';
import Script from 'next/script';
import { useParams, usePathname } from 'next/navigation';
import { Analytics } from '@vercel/analytics/react';
import {
  createLeetLyticsShareGuard,
  type LeetLyticsShareGuard,
} from '@/lib/share/leetlytics-guard';
import { analyticsRouteFor, filterAnalyticsEvent, shouldLoadAnalytics } from '@/lib/share/privacy';

export const LEETLYTICS_SCRIPT_ID = 'leetlytics';
export const LEETLYTICS_SCRIPT_SRC = 'https://leetlytics.com/js/leetlytics.js';
export const LEETLYTICS_WORKSPACE_KEY = 'wk_admin_N150Fa3u0Lvpd_d-5OI-U-yjUNQ4UbZ_';

const NATIVE_REPLACE_STATE =
  typeof History !== 'undefined' ? History.prototype.replaceState : undefined;

/**
 * Wraps Vercel Web Analytics and LeetLytics so excluded routes (`/t/[slug]`,
 * `/auth/*`, and `/account/*`) never load tracking scripts or emit page-view
 * events on either direct visits or client-side navigations.
 *
 * Because `next/script` appends scripts to `document.body` without unmount
 * cleanup, this watcher stays mounted and forces a full document navigation
 * whenever a client-side transition enters an excluded route after LeetLytics
 * has been injected, avoiding reload loops on direct excluded-route loads.
 */
export function AppAnalytics() {
  const pathname = usePathname();
  const params = useParams();
  const loadAnalytics = shouldLoadAnalytics(pathname);
  const tracked = analyticsRouteFor(pathname, params);
  const guardRef = useRef<LeetLyticsShareGuard | null>(null);

  useEffect(() => {
    const guard = createLeetLyticsShareGuard({
      win: window,
      doc: document,
      scriptId: LEETLYTICS_SCRIPT_ID,
      scriptSrc: LEETLYTICS_SCRIPT_SRC,
      nativeReplaceState: NATIVE_REPLACE_STATE,
    });
    guardRef.current = guard;

    let cancelled = false;
    // Defer wrapping history.pushState/replaceState by one microtask so Next.js
    // AppRouter's mount effect installs its history patch first.
    queueMicrotask(() => {
      if (!cancelled) {
        guard.ensureHistoryGuard();
      }
    });

    return () => {
      cancelled = true;
      guard.dispose();
      if (guardRef.current === guard) {
        guardRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    const guard = guardRef.current;
    if (!guard) return;

    if (guard.enforceForPathname(pathname)) {
      return;
    }

    if (loadAnalytics) {
      guard.markInjected();
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) {
          guard.ensureHistoryGuard();
        }
      });
      return () => {
        cancelled = true;
      };
    }
  }, [loadAnalytics, pathname]);

  const handleLeetLyticsLoad = useCallback(() => {
    const guard = guardRef.current;
    if (!guard) return;
    guard.markInjected();
    guard.ensureHistoryGuard();
    queueMicrotask(() => {
      guardRef.current?.ensureHistoryGuard();
    });
  }, []);

  if (!loadAnalytics) {
    return null;
  }

  return (
    <>
      <Analytics
        framework="next"
        route={tracked?.route ?? null}
        path={tracked?.path ?? null}
        beforeSend={filterAnalyticsEvent}
      />
      <Script
        id={LEETLYTICS_SCRIPT_ID}
        src={LEETLYTICS_SCRIPT_SRC}
        strategy="afterInteractive"
        async
        data-workspace-key={LEETLYTICS_WORKSPACE_KEY}
        onLoad={handleLeetLyticsLoad}
      />
    </>
  );
}
