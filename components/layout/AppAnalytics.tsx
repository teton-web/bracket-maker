'use client';

import { useParams, usePathname } from 'next/navigation';
import { Analytics } from '@vercel/analytics/react';
import { analyticsRouteFor, filterAnalyticsEvent, isSharePath } from '@/lib/share/privacy';

/**
 * Wraps Vercel Web Analytics so share-link routes (`/t/[slug]`) never emit page-view
 * events on either direct visits or client-side navigations.
 */
export function AppAnalytics() {
  const pathname = usePathname();
  const params = useParams();
  const sharePage = isSharePath(pathname);
  const tracked = analyticsRouteFor(pathname, params);

  if (sharePage) {
    return null;
  }

  return (
    <Analytics
      framework="next"
      route={tracked?.route ?? null}
      path={tracked?.path ?? null}
      beforeSend={filterAnalyticsEvent}
    />
  );
}
