/** Share links (BM-9): /t/<slug>, where the slug is 128 random bits in base64url. */
export const SHARE_SLUG_BYTES = 16;
/** 16 bytes in unpadded base64url are always 22 characters. */
export const SHARE_SLUG_PATTERN = /^[A-Za-z0-9_-]{22}$/;
/**
 * Every share API request names the account that initiated it; the server rejects
 * a mismatch with 403 before accessing the store or looking up the tournament.
 */
export const SHARE_USER_HEADER = 'x-share-user';

function base64Url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** A new unguessable slug from the platform CSPRNG (`randomBytes` is injectable for tests). */
export function createShareSlug(
  randomBytes: (length: number) => Uint8Array = (length) => crypto.getRandomValues(new Uint8Array(length))
): string {
  const bytes = randomBytes(SHARE_SLUG_BYTES);
  if (bytes.length !== SHARE_SLUG_BYTES) throw new Error('Share slugs need 16 random bytes');
  return base64Url(bytes);
}

export function isShareSlug(value: string): boolean {
  return SHARE_SLUG_PATTERN.test(value);
}

export function sharePath(slug: string): string {
  return `/t/${slug}`;
}
