/**
 * Guest pages that must stay reachable without a session. `/tournament` covers `/tournament/new` and
 * `/tournament/[id]`; `/t` covers the public read-only share pages `/t/[slug]` (BM-9).
 */
export const GUEST_ROUTES = [
  '/',
  '/history',
  '/players',
  '/stats',
  '/tournament',
  '/t',
  '/robots.txt',
  '/sitemap.xml',
] as const;

/** Signed-out auth screens. Neon also skips these by default; they are listed so a wider matcher cannot lock them. */
export const AUTH_PAGES = [
  '/auth/sign-in',
  '/auth/sign-up',
  '/auth/verify-email',
  '/auth/forgot-password',
  '/auth/reset-password',
] as const;

export const publicRoutes: string[] = [...GUEST_ROUTES, ...AUTH_PAGES];
