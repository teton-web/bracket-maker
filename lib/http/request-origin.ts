function firstHeaderValue(raw: string): string {
  return raw.split(',', 1)[0].trim();
}

function parseExpectedOrigin(protocol: 'http:' | 'https:', host: string): string | null {
  if (!host || /[\s/@?#\\,]/.test(host)) return null;
  let parsed: URL;
  try {
    parsed = new URL(`${protocol}//${host}`);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== protocol ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== '' ||
    !parsed.hostname
  ) {
    return null;
  }
  return parsed.origin;
}

function resolveExpectedOrigin(request: Request): string | null {
  let requestUrl: URL | null = null;
  try {
    requestUrl = new URL(request.url);
  } catch {
    requestUrl = null;
  }

  const rawForwardedProto = request.headers.get('x-forwarded-proto');
  let protocol: 'http:' | 'https:';
  if (rawForwardedProto !== null) {
    const proto = firstHeaderValue(rawForwardedProto).toLowerCase();
    if (proto !== 'http' && proto !== 'https') return null;
    protocol = `${proto}:`;
  } else if (requestUrl && (requestUrl.protocol === 'http:' || requestUrl.protocol === 'https:')) {
    protocol = requestUrl.protocol;
  } else {
    return null;
  }

  const rawForwardedHost = request.headers.get('x-forwarded-host');
  if (rawForwardedHost !== null) {
    return parseExpectedOrigin(protocol, firstHeaderValue(rawForwardedHost));
  }

  const rawHost = request.headers.get('host');
  if (rawHost !== null) {
    return parseExpectedOrigin(protocol, rawHost.trim());
  }

  if (!requestUrl || requestUrl.hostname.toLowerCase() === 'n') return null;
  return parseExpectedOrigin(protocol, requestUrl.host);
}

/**
 * Conservative same-origin check for state-changing requests.
 * - When `Origin` is present, it must parse as an http/https origin matching the request's
 *   effective target origin derived from `X-Forwarded-Host` / `Host` / `request.url` and
 *   `X-Forwarded-Proto` / `request.url` protocol.
 * - When `Origin` is absent, only requests with `Sec-Fetch-Site` of `same-origin` or `none`
 *   are allowed.
 */
export function isTrustedOrigin(request: Request): boolean {
  const secFetchSite = request.headers.get('sec-fetch-site')?.trim().toLowerCase() ?? null;
  if (secFetchSite === 'cross-site' || secFetchSite === 'same-site') return false;

  const originHeader = request.headers.get('origin');
  if (originHeader === null) {
    return secFetchSite === 'same-origin' || secFetchSite === 'none';
  }

  const trimmedOrigin = originHeader.trim();
  if (!trimmedOrigin || trimmedOrigin.toLowerCase() === 'null') return false;

  let originUrl: URL;
  try {
    originUrl = new URL(trimmedOrigin);
  } catch {
    return false;
  }

  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return false;
  if (originUrl.origin !== trimmedOrigin) return false;

  const expectedOrigin = resolveExpectedOrigin(request);
  return expectedOrigin !== null && originUrl.origin === expectedOrigin;
}

/** True when the request declares an `application/json` media type (ignoring parameters). */
export function isJsonContentType(request: Request): boolean {
  const raw = request.headers.get('content-type');
  if (!raw) return false;
  const mediaType = raw.split(';', 1)[0].trim().toLowerCase();
  return mediaType === 'application/json';
}
