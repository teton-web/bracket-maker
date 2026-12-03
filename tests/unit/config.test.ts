import { describe, expect, test } from 'bun:test';
import { hasLocalMatch } from 'next/dist/shared/lib/match-local-pattern';
import nextConfig from '../../next.config';

describe('next.config image optimizer localPatterns', () => {
  test('allowlists only static public assets and rejects share preview routes', () => {
    const patterns = nextConfig.images?.localPatterns;
    expect(patterns).toBeDefined();
    expect(patterns!.length).toBeGreaterThan(0);

    // Static assets in public/ remain optimizable without query strings
    for (const asset of [
      '/bracket-magic-banner.png',
      '/bracket-magic-banner-white.png',
      '/bracket-magic-icon.png',
    ]) {
      expect(hasLocalMatch(patterns, asset)).toBe(true);
      expect(hasLocalMatch(patterns, `${asset}?v=1`)).toBe(false);
    }

    // Dynamic share preview image routes and unallowlisted paths are rejected
    const slug = 'AAAAAAAAAAAAAAAAAAAAAA';
    for (const disallowed of [
      `/t/${slug}/opengraph-image`,
      `/t/${slug}/twitter-image`,
      `/t/${slug}/opengraph-image?v=1`,
      `/t/${slug}/twitter-image?v=1`,
      '/t/any-slug/opengraph-image',
      '/api/sync/tournaments',
      '/other.png',
    ]) {
      expect(hasLocalMatch(patterns, disallowed)).toBe(false);
    }
  });
});

describe('next.config response headers', () => {
  test('sets framing restrictions globally and no-referrer / no-store on share routes', async () => {
    expect(typeof nextConfig.headers).toBe('function');
    const rules = await nextConfig.headers!();

    const globalRule = rules.find((rule) => rule.source === '/:path*');
    expect(globalRule).toBeDefined();
    const globalHeaders = new Map(globalRule!.headers.map((h) => [h.key.toLowerCase(), h.value]));
    expect(globalHeaders.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(globalHeaders.get('x-frame-options')).toBe('DENY');
    expect(globalHeaders.get('referrer-policy')).toBe('strict-origin');

    const shareRule = rules.find((rule) => rule.source === '/t/:path*');
    expect(shareRule).toBeDefined();
    const shareHeaders = new Map(shareRule!.headers.map((h) => [h.key.toLowerCase(), h.value]));
    expect(shareHeaders.get('referrer-policy')).toBe('no-referrer');
    expect(shareHeaders.get('cache-control')).toBe('no-store');

    // Share rule must appear after the global rule so Referrer-Policy: no-referrer overrides strict-origin
    expect(rules.indexOf(shareRule!)).toBeGreaterThan(rules.indexOf(globalRule!));
  });
});
