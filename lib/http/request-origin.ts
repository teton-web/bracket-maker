/**
 * Conservative same-origin check for state-changing requests.
 * - When `Origin` is present, it must parse as an http/https origin matching the request's
 *   origin and host (or https with matching host when behind a TLS-terminating proxy setting
 *   `X-Forwarded-Proto: https`).
 * - When `Origin` is absent, only requests with `Sec-Fetch-Site` of `same-origin` or `none`
 *   are allowed.
 */
export function isTrustedOrigin(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? null;
  if (secFetchSite === 'cross-site') return false;

  const originHeader = request.headers.get('origin');
  if (originHeader === null) {
    return secFetchSite === 'same-origin' || secFetchSite === 'none';
  }

  const trimmedOrigin = originHeader.trim();
  if (!trimmedOrigin || trimmedOrigin.toLowerCase() === 'null') return false;

  let originUrl: URL;
  let requestUrl: URL;
  try {
    originUrl = new URL(trimmedOrigin);
    requestUrl = new URL(request.url);
  } catch {
    return false;
  }

  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  if (originUrl.origin !== trimmedOrigin) return false;

  const requestHost = requestUrl.host.toLowerCase();
  if (originUrl.host.toLowerCase() !== requestHost) return false;

  const hostHeader = request.headers.get('host')?.trim().toLowerCase();
  if (hostHeader && hostHeader !== requestHost) return false;

  if (originUrl.origin === requestUrl.origin) return true;

  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return originUrl.protocol === 'https:' && forwardedProto === 'https';
}

/** True when the request declares an `application/json` media type (ignoring parameters). */
export function isJsonContentType(request: Request): boolean {
  const raw = request.headers.get('content-type');
  if (!raw) return false;
  const mediaType = raw.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}
