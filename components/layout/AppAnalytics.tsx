'use client';

import Script from 'next/script';
import { useParams, usePathname } from 'next/navigation';
import { Analytics } from '@vercel/analytics/react';
import { analyticsRouteFor, filterAnalyticsEvent, shouldLoadAnalytics } from '@/lib/share/privacy';

export const LEETLYTICS_SCRIPT_SRC = 'https://leetlytics.com/js/leetlytics.js';
export const LEETLYTICS_WORKSPACE_KEY = 'wk_admin_N150Fa3u0Lvpd_d-5OI-U-yjUNQ4UbZ_';

/**
 * Wraps Vercel Web Analytics and LeetLytics so share-link routes (`/t/[slug]`)
 * never load tracking scripts or emit page-view events on either direct visits
 * or client-side navigations.
 */
export function AppAnalytics() {
  const pathname = usePathname();
  const params = useParams();
  const tracked = analyticsRouteFor(pathname, params);

  if (!shouldLoadAnalytics(pathname)) {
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
        id="leetlytics"
        src={LEETLYTICS_SCRIPT_SRC}
        strategy="afterInteractive"
        async
        data-workspace-key={LEETLYTICS_WORKSPACE_KEY}
      />
    </>
  );
}
