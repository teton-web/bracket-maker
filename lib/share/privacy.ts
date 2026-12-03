import type { BeforeSendEvent } from '@vercel/analytics/react';

const SHARE_PATH_PATTERN = /^\/t(?:\/|$)/i;

/** Whether a pathname belongs to the read-only share route tree (`/t` or `/t/[slug]...`). */
export function isSharePath(pathname: string | null | undefined): boolean {
  if (!pathname) return false;
  if (SHARE_PATH_PATTERN.test(pathname)) return true;
  try {
    return SHARE_PATH_PATTERN.test(decodeURIComponent(pathname));
  } catch {
    return false;
  }
}

/**
 * Whether third-party analytics scripts may load for the given pathname.
 * Fails closed for missing pathnames, share routes (`/t` and `/t/*`), and the
 * prerendered `/_not-found` template (which can also serve unmatched `/t/*` URLs).
 */
export function shouldLoadAnalytics(pathname: string | null | undefined): boolean {
  if (!pathname || pathname === '/_not-found') return false;
  return !isSharePath(pathname);
}

/** Extract the pathname from a full URL or relative path for analytics filtering. */
function pathnameFromUrl(url: string): string | null {
  if (!url) return null;
  try {
    return new URL(url, 'https://bracket-magic.local').pathname;
  } catch {
    return url;
  }
}

/**
 * Analytics `beforeSend` filter that omits events for share-link routes so share slugs
 * are never sent to analytics.
 */
export function filterAnalyticsEvent(event: BeforeSendEvent): BeforeSendEvent | null {
  const pathname = pathnameFromUrl(event.url);
  if (pathname === null || isSharePath(pathname)) return null;
  return event;
}

/**
 * Compute a parameterized route pattern (e.g. `/tournament/[id]`) for non-share routes
 * so page-view tracking stays explicit without auto-tracking share URLs.
 */
export function analyticsRouteFor(
  pathname: string | null,
  params: Record<string, string | string[] | undefined> | null
): { route: string; path: string } | null {
  if (!pathname || isSharePath(pathname)) return null;
  if (!params) return { route: pathname, path: pathname };
  let route = pathname;
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === 'string' && value.length > 0) {
      const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      route = route.replace(new RegExp(`/${escaped}(?=[/?#]|$)`), `/[${key}]`);
    } else if (Array.isArray(value) && value.length > 0) {
      const joined = value.join('/');
      const escaped = joined.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      route = route.replace(new RegExp(`/${escaped}(?=[/?#]|$)`), `/[...${key}]`);
    }
  }
  return { route, path: pathname };
}
