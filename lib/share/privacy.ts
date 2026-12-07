import type { BeforeSendEvent } from '@vercel/analytics/react';

const SHARE_PATH_PATTERN = /^\/t(?:\/|$)/i;
const SENSITIVE_AUTH_PATH_PATTERN = /^\/(?:auth|account)(?:\/|$)/i;

function matchesPathPattern(pathname: string | null | undefined, pattern: RegExp): boolean {
  if (!pathname) return false;
  if (pattern.test(pathname)) return true;
  try {
    return pattern.test(decodeURIComponent(pathname));
  } catch {
    return false;
  }
}

/** Whether a pathname belongs to the read-only share route tree (`/t` or `/t/[slug]...`). */
export function isSharePath(pathname: string | null | undefined): boolean {
  return matchesPathPattern(pathname, SHARE_PATH_PATTERN);
}

/** Whether a pathname belongs to an auth or account route (`/auth`, `/auth/*`, `/account`, `/account/*`). */
export function isSensitiveAuthPath(pathname: string | null | undefined): boolean {
  return matchesPathPattern(pathname, SENSITIVE_AUTH_PATH_PATTERN);
}

/** Whether analytics scripts and telemetry must be excluded for the given pathname. */
export function isAnalyticsExcludedPath(pathname: string | null | undefined): boolean {
  return isSharePath(pathname) || isSensitiveAuthPath(pathname);
}

/**
 * Whether third-party analytics scripts may load for the given pathname.
 * Fails closed for missing pathnames, share routes (`/t` and `/t/*`), auth and
 * account routes (`/auth/*`, `/account/*`), and the prerendered `/_not-found`
 * template (which can also serve unmatched `/t/*` URLs).
 */
export function shouldLoadAnalytics(pathname: string | null | undefined): boolean {
  if (!pathname || pathname === '/_not-found') return false;
  return !isAnalyticsExcludedPath(pathname);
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
 * Analytics `beforeSend` filter that omits events for share, auth, and account
 * routes so those URLs are never sent to analytics.
 */
export function filterAnalyticsEvent(event: BeforeSendEvent): BeforeSendEvent | null {
  const pathname = pathnameFromUrl(event.url);
  if (pathname === null || isAnalyticsExcludedPath(pathname)) return null;
  return event;
}

/**
 * Compute a parameterized route pattern (e.g. `/tournament/[id]`) for tracked routes
 * so page-view tracking stays explicit without auto-tracking excluded URLs.
 */
export function analyticsRouteFor(
  pathname: string | null,
  params: Record<string, string | string[] | undefined> | null
): { route: string; path: string } | null {
  if (!pathname || isAnalyticsExcludedPath(pathname)) return null;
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
