import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createShare, listShares, revokeShare } from '@/lib/share/handlers';
import { createMemoryShareStore } from '@/lib/share/memory-store';
import { renderShareImage } from '@/lib/share/og-image';
import { loadSharedTournament } from '@/lib/share/server';
import { SHARE_SLUG_BYTES, SHARE_SLUG_PATTERN, createShareSlug, isShareSlug, sharePath } from '@/lib/share/slug';
import { analyticsRouteFor, filterAnalyticsEvent, isSharePath, shouldLoadAnalytics } from '@/lib/share/privacy';
import { summarizeTournament } from '@/lib/share/summary';
import { getTournamentWinner } from '@/lib/champion';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { generateBracket, updateMatchResult } from '@/lib/bracket';
import type { Player, Tournament } from '@/types/tournament';
import { tournamentData } from './helpers/sync';

// WCP bm-9: share links. Unguessable slugs, owner-only create / list / revoke, and
// /t/[slug] resolves only active links to existing tournaments.

const ALICE = 'user-alice';
const BOB = 'user-bob';

describe('share slugs', () => {
  test('are 128 random bits in unpadded base64url', () => {
    expect(SHARE_SLUG_BYTES * 8).toBe(128);
    const slug = createShareSlug();
    expect(slug).toMatch(SHARE_SLUG_PATTERN);
    expect(slug).toHaveLength(22);
    expect(slug).not.toContain('=');
  });

  test('encode the random bytes exactly', () => {
    expect(createShareSlug(() => new Uint8Array(16))).toBe('AAAAAAAAAAAAAAAAAAAAAA');
    expect(createShareSlug(() => new Uint8Array(16).fill(255))).toBe('_____________________w');
    expect(createShareSlug(() => Uint8Array.from({ length: 16 }, (_, i) => i * 16 + 15))).toBe('Dx8vP09fb3-Pn6-_z9_v_w');
    expect(() => createShareSlug(() => new Uint8Array(8))).toThrow();
  });

  test('come from the CSPRNG and do not repeat', () => {
    const slugs = new Set(Array.from({ length: 2000 }, () => createShareSlug()));
    expect(slugs.size).toBe(2000);
    for (const slug of slugs) expect(isShareSlug(slug)).toBe(true);
  });

  test('anything else is not a slug', () => {
    for (const value of ['', 'short', 'a'.repeat(23), 'AAAAAAAAAAAAAAAAAAAAA=', 'AAAAAAAAAAAAAAAAAAAA+/', '../../etc/passwd']) {
      expect(isShareSlug(value)).toBe(false);
    }
    expect(sharePath('AAAAAAAAAAAAAAAAAAAAAA')).toBe('/t/AAAAAAAAAAAAAAAAAAAAAA');
  });
});

function setup() {
  const sync = createMemorySyncStore();
  const shares = createMemoryShareStore(sync);
  let n = 0;
  const deps = (user: string | null, store: typeof shares | null = shares) => ({
    getUserId: async () => user,
    getStore: () => store,
    newSlug: () => `slug${String(++n).padStart(18, '0')}`,
  });
  return { sync, shares, deps };
}

const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request('http://localhost/api/shares', {
    method: 'POST',
    headers: {
      Origin: 'http://localhost',
      'Content-Type': 'application/json',
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const list = (tournamentId: string) => new Request(`http://localhost/api/shares?tournamentId=${tournamentId}`);

describe('share API', () => {
  test('401 without a session, 503 without a database', async () => {
    const { deps } = setup();
    expect((await createShare(deps(null), post({ tournamentId: 't1' }))).status).toBe(401);
    expect((await listShares(deps(null), list('t1'))).status).toBe(401);
    expect((await revokeShare(deps(null), 'slug000000000000000001')).status).toBe(401);
    expect((await createShare(deps(ALICE, null), post({ tournamentId: 't1' }))).status).toBe(503);
  });

  test('the owner creates, lists and revokes links to a synced tournament', async () => {
    const { sync, deps } = setup();
    await sync.insert('tournaments', ALICE, { id: 't1', name: 'Cup', data: tournamentData('t1', 'Cup') });

    const created = await createShare(deps(ALICE), post({ tournamentId: 't1' }));
    expect(created.status).toBe(201);
    const { share } = await created.json();
    expect(share).toMatchObject({ tournamentId: 't1', revokedAt: null });
    await createShare(deps(ALICE), post({ tournamentId: 't1' }));

    const listed = await (await listShares(deps(ALICE), list('t1'))).json();
    expect(listed.shares.map((s: { slug: string }) => s.slug)).toEqual([share.slug, 'slug000000000000000002']);

    expect((await revokeShare(deps(ALICE), share.slug)).status).toBe(204);
    // Revoking twice, or a slug that never existed, is a 404
    expect((await revokeShare(deps(ALICE), share.slug)).status).toBe(404);
    expect((await revokeShare(deps(ALICE), 'nope000000000000000000')).status).toBe(404);
    const after = await (await listShares(deps(ALICE), list('t1'))).json();
    expect(after.shares.map((s: { slug: string }) => s.slug)).toEqual(['slug000000000000000002']);
  });

  test("other users can't share, list or revoke someone else's tournament or link", async () => {
    const { sync, shares, deps } = setup();
    await sync.insert('tournaments', ALICE, { id: 't1', name: 'Cup', data: tournamentData('t1') });
    const { share } = await (await createShare(deps(ALICE), post({ tournamentId: 't1' }))).json();

    expect((await createShare(deps(BOB), post({ tournamentId: 't1' }))).status).toBe(404);
    expect((await listShares(deps(BOB), list('t1'))).status).toBe(404);
    expect((await revokeShare(deps(BOB), share.slug)).status).toBe(404);
    // Same answer as a tournament that doesn't exist at all
    expect(await (await createShare(deps(BOB), post({ tournamentId: 't1' }))).json()).toEqual(
      await (await createShare(deps(BOB), post({ tournamentId: 'missing' }))).json()
    );
    // Alice's link still works
    expect((await loadSharedTournament(share.slug, () => shares))?.id).toBe('t1');
  });

  test('rejects bad input', async () => {
    const { deps } = setup();
    expect((await createShare(deps(ALICE), post('not json'))).status).toBe(400);
    expect((await createShare(deps(ALICE), post({}))).status).toBe(400);
    expect((await createShare(deps(ALICE), post({ tournamentId: 'bad id!' }))).status).toBe(400);
    expect((await listShares(deps(ALICE), list('bad%20id'))).status).toBe(404);
    expect((await revokeShare(deps(ALICE), '../secret')).status).toBe(404);
  });
});

describe('loadSharedTournament (/t/[slug])', () => {
  test('resolves an active link and stops at revoke, delete, unknown or malformed slugs', async () => {
    const { sync, shares, deps } = setup();
    await sync.insert('tournaments', ALICE, { id: 't1', name: 'Cup', data: tournamentData('t1', 'Cup') });
    const { share } = await (await createShare(deps(ALICE), post({ tournamentId: 't1' }))).json();
    const store = () => shares;

    const shared = await loadSharedTournament(share.slug, store);
    expect(shared?.name).toBe('Cup');
    expect(shared?.createdAt).toBeInstanceOf(Date);

    expect(await loadSharedTournament('unknown000000000000000', store)).toBeNull();
    expect(await loadSharedTournament('not-a-slug', store)).toBeNull();

    await revokeShare(deps(ALICE), share.slug);
    expect(await loadSharedTournament(share.slug, store)).toBeNull();

    // Deleting the tournament takes its links with it
    const { share: second } = await (await createShare(deps(ALICE), post({ tournamentId: 't1' }))).json();
    expect(await loadSharedTournament(second.slug, store)).not.toBeNull();
    await sync.remove('tournaments', ALICE, 't1');
    expect(await loadSharedTournament(second.slug, store)).toBeNull();
  });

  test('is a 404 (null) without a database, and never reads the store for a malformed slug', async () => {
    expect(await loadSharedTournament('AAAAAAAAAAAAAAAAAAAAAA', () => null)).toBeNull();
    let called = false;
    expect(
      await loadSharedTournament('../x', () => {
        called = true;
        return null;
      })
    ).toBeNull();
    expect(called).toBe(false);
  });

  test('skips data this app cannot read', async () => {
    const { sync, shares, deps } = setup();
    await sync.insert('tournaments', ALICE, { id: 't1', name: 'x', data: { id: 't1', format: 'future' } });
    const { share } = await (await createShare(deps(ALICE), post({ tournamentId: 't1' }))).json();
    expect(await loadSharedTournament(share.slug, () => shares)).toBeNull();
  });

  test('fails closed to 404 on page loader and OG image when stored matches have out-of-range rounds', async () => {
    const { sync, shares, deps } = setup();
    const invalidStored = tournamentData('t1', 'Stored Cup', {
      format: 'single-elimination',
      matches: [
        {
          id: 'w-bad',
          bracket: 'winners',
          round: 500,
          position: 1,
          player1Id: 't1-p1',
          player2Id: 't1-p2',
          player1Score: null,
          player2Score: null,
          winnerId: null,
          isBye: false,
          nextMatchId: null,
          nextMatchPosition: null,
          loserNextMatchId: null,
          loserNextMatchPosition: null,
        },
      ],
    });
    await sync.insert('tournaments', ALICE, { id: 't1', name: 'Stored Cup', data: invalidStored });
    const { share } = await (await createShare(deps(ALICE), post({ tournamentId: 't1' }))).json();

    expect(await loadSharedTournament(share.slug, () => shares)).toBeNull();
    const ogResponse = await renderShareImage(share.slug, (s) => loadSharedTournament(s, () => shares));
    expect(ogResponse.status).toBe(404);
    expect(ogResponse.headers.get('cache-control')).toBe('no-store');
    expect(await ogResponse.text()).not.toContain('Stored Cup');
  });
});

function playedTournament(format: Tournament['format'], playerCount: number): Tournament {
  const players: Player[] = Array.from({ length: playerCount }, (_, i) => ({ id: `p${i + 1}`, name: `Player ${i + 1}`, seed: i + 1 }));
  let matches = generateBracket(players, format);
  // Player with the lower seed number wins every match
  for (let guard = 0; guard < 200; guard++) {
    const next = matches.find((m) => m.player1Id && m.player2Id && !m.winnerId && !m.isBye);
    if (!next) break;
    const p1Wins = Number(next.player1Id!.slice(1)) < Number(next.player2Id!.slice(1));
    matches = updateMatchResult(matches, next.id, p1Wins ? 2 : 0, p1Wins ? 0 : 2);
  }
  return {
    id: 't',
    name: 'Season finale',
    format,
    status: 'completed',
    players,
    matches,
    createdAt: new Date('2026-11-01T00:00:00Z'),
    completedAt: new Date('2026-11-02T00:00:00Z'),
  };
}

describe('summarizeTournament (share title, description and OG image)', () => {
  test('names the champion of a completed tournament', () => {
    for (const format of ['single-elimination', 'double-elimination', 'round-robin'] as const) {
      const tournament = playedTournament(format, 4);
      const summary = summarizeTournament(tournament);
      expect(getTournamentWinner(tournament)?.name).toBe('Player 1');
      expect(summary.champion).toBe('Player 1');
      expect(summary.status).toBe('Completed');
      expect(summary.description).toContain('Champion: Player 1');
    }
  });

  test('shows status and progress, and no champion, before the end', () => {
    const tournament = { ...playedTournament('single-elimination', 4), status: 'active' as const };
    const summary = summarizeTournament(tournament);
    expect(summary.champion).toBeNull();
    expect(summary.format).toBe('Single Elimination');
    expect(summary.description).toBe('Single Elimination tournament with 4 players. In progress, 3 of 3 matches played.');
    const draft = summarizeTournament({ ...tournament, status: 'draft', matches: [] });
    expect(draft.description).toBe('Single Elimination tournament with 4 players. Not started.');
  });
});

describe('share routes', () => {
  test('/t/[slug] and its images are dynamic and 404 through the shared loader', () => {
    const page = readFileSync('app/t/[slug]/page.tsx', 'utf8');
    expect(page).toContain("export const dynamic = 'force-dynamic'");
    expect(page).toContain('notFound()');
    expect(page).toContain('index: false');
    for (const file of ['app/t/[slug]/opengraph-image.tsx', 'app/t/[slug]/twitter-image.tsx']) {
      const source = readFileSync(file, 'utf8');
      expect(source).toContain("export const dynamic = 'force-dynamic'");
      expect(source).toContain('renderShareImage');
    }
    const image = readFileSync('lib/share/og-image.tsx', 'utf8');
    expect(image).toMatch(/if \(!tournament\) \{\s*return new Response\('Not found', \{ status: 404/);
  });

  test('the migration adds shares with a cascading owner-scoped foreign key', () => {
    const sql = readFileSync('drizzle/0001_share_links.sql', 'utf8');
    expect(sql).toContain('CREATE TABLE "shares"');
    expect(sql).toContain('"slug" text PRIMARY KEY NOT NULL');
    expect(sql).toContain('"revoked_at" timestamp with time zone');
    expect(sql).toContain(
      'FOREIGN KEY ("tournament_id","owner_id") REFERENCES "public"."tournaments"("id","owner_id") ON DELETE cascade'
    );
  });

  test('share-path analytics filter omits share slugs and keeps normal routes', () => {
    const slug = 'SynthSlug01234567890AB';
    expect(isSharePath('/t')).toBe(true);
    expect(isSharePath(`/t/${slug}`)).toBe(true);
    expect(isSharePath(`/t/${slug}/opengraph-image`)).toBe(true);
    expect(isSharePath(`/%74/${slug}`)).toBe(true);
    expect(isSharePath('/')).toBe(false);
    expect(isSharePath('/tournament/abc')).toBe(false);
    expect(isSharePath('/team')).toBe(false);

    expect(filterAnalyticsEvent({ type: 'pageview', url: `https://www.bracket-magic.com/t/${slug}` })).toBeNull();
    expect(filterAnalyticsEvent({ type: 'event', url: `https://www.bracket-magic.com/t/${slug}?ref=1` })).toBeNull();
    expect(filterAnalyticsEvent({ type: 'pageview', url: `/t/${slug}` })).toBeNull();
    expect(filterAnalyticsEvent({ type: 'pageview', url: 'https://www.bracket-magic.com/t' })).toBeNull();

    const homeEvent = { type: 'pageview' as const, url: 'https://www.bracket-magic.com/' };
    expect(filterAnalyticsEvent(homeEvent)).toEqual(homeEvent);
    const editorEvent = { type: 'pageview' as const, url: 'https://www.bracket-magic.com/tournament/t1' };
    expect(filterAnalyticsEvent(editorEvent)).toEqual(editorEvent);

    expect(analyticsRouteFor(`/t/${slug}`, { slug })).toBeNull();
    expect(analyticsRouteFor('/tournament/t1', { id: 't1' })).toEqual({
      route: '/tournament/[id]',
      path: '/tournament/t1',
    });
    expect(analyticsRouteFor('/', {})).toEqual({ route: '/', path: '/' });
  });

  test('shouldLoadAnalytics allows app routes and fails closed on share and not-found paths', () => {
    const slug = 'SynthSlug01234567890AB';
    expect(shouldLoadAnalytics('/')).toBe(true);
    expect(shouldLoadAnalytics('/tournament/abc')).toBe(true);
    expect(shouldLoadAnalytics('/players')).toBe(true);
    expect(shouldLoadAnalytics('/team')).toBe(true);

    expect(shouldLoadAnalytics('/t')).toBe(false);
    expect(shouldLoadAnalytics('/t/missing')).toBe(false);
    expect(shouldLoadAnalytics(`/t/${slug}`)).toBe(false);
    expect(shouldLoadAnalytics(`/t/${slug}/opengraph-image`)).toBe(false);
    expect(shouldLoadAnalytics(`/%74/${slug}`)).toBe(false);
    expect(shouldLoadAnalytics('/_not-found')).toBe(false);
    expect(shouldLoadAnalytics('')).toBe(false);
    expect(shouldLoadAnalytics(null)).toBe(false);
    expect(shouldLoadAnalytics(undefined)).toBe(false);
  });

  test('root layout, share layout, sync provider, and account menu omit share-route analytics and session checks', () => {
    const rootLayout = readFileSync('app/layout.tsx', 'utf8');
    expect(rootLayout).toContain('<AppAnalytics />');
    expect(rootLayout).not.toContain('@vercel/analytics/react');
    expect(rootLayout).not.toContain('leetlytics.com');
    expect(rootLayout).not.toContain('wk_admin_');

    const appAnalytics = readFileSync('components/layout/AppAnalytics.tsx', 'utf8');
    expect(appAnalytics).toContain("from 'next/script'");
    expect(appAnalytics).toContain('shouldLoadAnalytics');
    expect(appAnalytics).toContain('https://leetlytics.com/js/leetlytics.js');
    expect(appAnalytics).toContain('wk_admin_N150Fa3u0Lvpd_d-5OI-U-yjUNQ4UbZ_');
    expect(appAnalytics).toContain('data-workspace-key');

    const shareLayout = readFileSync('app/t/layout.tsx', 'utf8');
    expect(shareLayout).toContain("referrer: 'no-referrer'");

    const syncProvider = readFileSync('components/sync/SyncProvider.tsx', 'utf8');
    expect(syncProvider).toContain('isSharePath');

    const accountMenu = readFileSync('components/auth/AccountMenu.tsx', 'utf8');
    expect(accountMenu).toContain('isSharePath');
  });
});
