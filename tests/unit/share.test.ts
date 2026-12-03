import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { createShare, listShares, revokeShare } from '@/lib/share/handlers';
import { createMemoryShareStore } from '@/lib/share/memory-store';
import { renderShareImage } from '@/lib/share/og-image';
import { loadSharedTournament } from '@/lib/share/server';
import { SHARE_SLUG_BYTES, SHARE_SLUG_PATTERN, createShareSlug, isShareSlug, sharePath } from '@/lib/share/slug';
import { analyticsRouteFor, filterAnalyticsEvent, isSharePath, shouldLoadAnalytics } from '@/lib/share/privacy';
import {
  createLeetLyticsShareGuard,
  resolveSameOriginShareUrl,
  type ShareGuardClickEvent,
  type ShareGuardDocument,
  type ShareGuardPageShowEvent,
  type ShareGuardPopStateEvent,
  type ShareGuardRemovableNode,
  type ShareGuardWindow,
} from '@/lib/share/leetlytics-guard';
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
    expect(appAnalytics).toContain('createLeetLyticsShareGuard');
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

function createGuardHarness(initialHref = 'https://www.bracket-magic.com/') {
  let currentUrl = new URL(initialHref);
  const assignCalls: string[] = [];
  const replaceCalls: string[] = [];
  const nativeReplaceCalls: Array<string | URL | null | undefined> = [];
  const underlyingPushCalls: Array<string | URL | null | undefined> = [];
  const underlyingReplaceCalls: Array<string | URL | null | undefined> = [];
  const popstateListeners: Array<{ fn: (event: ShareGuardPopStateEvent) => void; capture: boolean }> = [];
  const pageshowListeners: Array<{ fn: (event: ShareGuardPageShowEvent) => void; capture: boolean }> = [];
  const clickListeners: Array<{ fn: (event: ShareGuardClickEvent) => void; capture: boolean }> = [];

  const nodes = new Set<ShareGuardRemovableNode>();
  const addDomNode = () => {
    const node: ShareGuardRemovableNode = {
      remove() {
        nodes.delete(node);
      },
    };
    nodes.add(node);
    return node;
  };

  const nativeReplaceState = (_data: unknown, _unused: string, url?: string | URL | null) => {
    nativeReplaceCalls.push(url);
    if (url != null && url !== '') {
      currentUrl = new URL(String(url), currentUrl.href);
    }
  };

  function addWindowListener(
    type: 'popstate',
    listener: (event: ShareGuardPopStateEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  function addWindowListener(
    type: 'pageshow',
    listener: (event: ShareGuardPageShowEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  function addWindowListener(
    type: 'popstate' | 'pageshow',
    listener: ((event: ShareGuardPopStateEvent) => void) | ((event: ShareGuardPageShowEvent) => void),
    options?: boolean | AddEventListenerOptions
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    if (type === 'popstate') {
      popstateListeners.push({ fn: listener as (event: ShareGuardPopStateEvent) => void, capture });
    } else {
      pageshowListeners.push({ fn: listener as (event: ShareGuardPageShowEvent) => void, capture });
    }
  }

  function removeWindowListener(
    type: 'popstate',
    listener: (event: ShareGuardPopStateEvent) => void,
    options?: boolean | EventListenerOptions
  ): void;
  function removeWindowListener(
    type: 'pageshow',
    listener: (event: ShareGuardPageShowEvent) => void,
    options?: boolean | EventListenerOptions
  ): void;
  function removeWindowListener(
    type: 'popstate' | 'pageshow',
    listener: ((event: ShareGuardPopStateEvent) => void) | ((event: ShareGuardPageShowEvent) => void),
    options?: boolean | EventListenerOptions
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    if (type === 'popstate') {
      const index = popstateListeners.findIndex((entry) => entry.fn === listener && entry.capture === capture);
      if (index !== -1) popstateListeners.splice(index, 1);
    } else {
      const index = pageshowListeners.findIndex((entry) => entry.fn === listener && entry.capture === capture);
      if (index !== -1) pageshowListeners.splice(index, 1);
    }
  }

  const win: ShareGuardWindow = {
    location: {
      get href() {
        return currentUrl.href;
      },
      get origin() {
        return currentUrl.origin;
      },
      get pathname() {
        return currentUrl.pathname;
      },
      assign(url: string) {
        assignCalls.push(url);
      },
      replace(url: string) {
        replaceCalls.push(url);
      },
    },
    history: {
      pushState(_data: unknown, _unused: string, url?: string | URL | null) {
        underlyingPushCalls.push(url);
        if (url != null && url !== '') {
          currentUrl = new URL(String(url), currentUrl.href);
        }
      },
      replaceState(_data: unknown, _unused: string, url?: string | URL | null) {
        underlyingReplaceCalls.push(url);
        if (url != null && url !== '') {
          currentUrl = new URL(String(url), currentUrl.href);
        }
      },
    },
    addEventListener: addWindowListener,
    removeEventListener: removeWindowListener,
  };

  const doc: ShareGuardDocument = {
    querySelectorAll() {
      return Array.from(nodes);
    },
    addEventListener(_type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      clickListeners.push({ fn: listener, capture });
    },
    removeEventListener(_type, listener, options) {
      const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
      const index = clickListeners.findIndex((entry) => entry.fn === listener && entry.capture === capture);
      if (index !== -1) clickListeners.splice(index, 1);
    },
  };

  const dispatchPopState = () => {
    let stopped = false;
    const event: ShareGuardPopStateEvent = {
      stopImmediatePropagation() {
        stopped = true;
      },
    };
    const ordered = [
      ...popstateListeners.filter((entry) => entry.capture),
      ...popstateListeners.filter((entry) => !entry.capture),
    ];
    for (const entry of ordered) {
      entry.fn(event);
      if (stopped) break;
    }
    return { stopped };
  };

  const dispatchPageShow = (persisted: boolean) => {
    const event: ShareGuardPageShowEvent = { persisted };
    const ordered = [
      ...pageshowListeners.filter((entry) => entry.capture),
      ...pageshowListeners.filter((entry) => !entry.capture),
    ];
    for (const entry of ordered) {
      entry.fn(event);
    }
  };

  const dispatchClick = (href: string, overrides: Partial<ShareGuardClickEvent & { targetAttr: string; download: boolean }> = {}) => {
    let prevented = false;
    let stopped = false;
    const anchor = {
      href,
      target: overrides.targetAttr ?? '',
      hasAttribute: (name: string) => name === 'download' && Boolean(overrides.download),
    };
    const event: ShareGuardClickEvent = {
      defaultPrevented: overrides.defaultPrevented ?? false,
      button: overrides.button ?? 0,
      metaKey: overrides.metaKey ?? false,
      ctrlKey: overrides.ctrlKey ?? false,
      shiftKey: overrides.shiftKey ?? false,
      altKey: overrides.altKey ?? false,
      target: { closest: (sel: string) => (sel === 'a[href]' ? anchor : null) },
      preventDefault() {
        prevented = true;
      },
      stopImmediatePropagation() {
        stopped = true;
      },
    };
    for (const entry of [...clickListeners]) {
      entry.fn(event);
      if (stopped) break;
    }
    return { prevented, stopped };
  };

  const setHref = (href: string) => {
    currentUrl = new URL(href, currentUrl.href);
  };

  return {
    win,
    doc,
    nodes,
    addDomNode,
    nativeReplaceState,
    assignCalls,
    replaceCalls,
    nativeReplaceCalls,
    underlyingPushCalls,
    underlyingReplaceCalls,
    dispatchPopState,
    dispatchPageShow,
    dispatchClick,
    setHref,
    popstateListeners,
    pageshowListeners,
    clickListeners,
  };
}

describe('LeetLytics share-route navigation guard', () => {
  const scriptSrc = 'https://leetlytics.com/js/leetlytics.js';

  test('resolveSameOriginShareUrl matches same-origin share paths and ignores everything else', () => {
    const loc = { href: 'https://www.bracket-magic.com/', origin: 'https://www.bracket-magic.com' };
    expect(resolveSameOriginShareUrl('/t', loc)).toBe('https://www.bracket-magic.com/t');
    expect(resolveSameOriginShareUrl('/t/SynthSlug01234567890AB?x=1#top', loc)).toBe(
      'https://www.bracket-magic.com/t/SynthSlug01234567890AB?x=1#top'
    );
    expect(resolveSameOriginShareUrl('/%74/abc', loc)).toBe('https://www.bracket-magic.com/%74/abc');
    expect(resolveSameOriginShareUrl('/T/abc', loc)).toBe('https://www.bracket-magic.com/T/abc');
    expect(resolveSameOriginShareUrl('t/abc', loc)).toBe('https://www.bracket-magic.com/t/abc');
    expect(resolveSameOriginShareUrl(new URL('https://www.bracket-magic.com/t/abc'), loc)).toBe(
      'https://www.bracket-magic.com/t/abc'
    );

    expect(resolveSameOriginShareUrl('/players', loc)).toBeNull();
    expect(resolveSameOriginShareUrl('/team', loc)).toBeNull();
    expect(resolveSameOriginShareUrl('https://evil.example/t/abc', loc)).toBeNull();
    expect(resolveSameOriginShareUrl('', loc)).toBeNull();
    expect(resolveSameOriginShareUrl(null, loc)).toBeNull();
    expect(resolveSameOriginShareUrl(undefined, loc)).toBeNull();
  });

  test('does not reload on direct share visits where LeetLytics was never injected', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/t/SynthSlug01234567890AB');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    guard.ensureHistoryGuard();

    expect(guard.isActive()).toBe(false);
    expect(guard.enforceForPathname('/t/SynthSlug01234567890AB')).toBe(false);
    h.win.history.replaceState(null, '', '/t/SynthSlug01234567890AB');
    h.dispatchPopState();
    h.dispatchClick('/t/another');

    expect(h.assignCalls).toEqual([]);
    expect(h.replaceCalls).toEqual([]);
    expect(h.underlyingReplaceCalls).toEqual(['/t/SynthSlug01234567890AB']);
    guard.dispose();
  });

  test('intercepts pushState before tracker wrappers see a share slug and preserves non-share navigations', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    guard.ensureHistoryGuard();
    guard.markInjected();
    h.addDomNode();

    const trackerSeen: string[] = [];
    const beforeTrackerPush = h.win.history.pushState;
    h.win.history.pushState = function trackerPush(data, unused, url) {
      const res = beforeTrackerPush.call(this, data, unused, url);
      trackerSeen.push(h.win.location.pathname);
      return res;
    };
    // Re-wrap after script onLoad so our guard sits outside the tracker hook.
    guard.ensureHistoryGuard();

    // Non-share navigation passes through to Next.js and tracker normally.
    h.win.history.pushState(null, '', '/players');
    expect(trackerSeen).toEqual(['/players']);
    expect(h.assignCalls).toEqual([]);

    // Share navigation is stopped before tracker runs, removes nodes, and forces full load.
    h.win.history.pushState(null, '', '/t/SecretSlug123456789012');
    expect(trackerSeen).toEqual(['/players']);
    expect(h.nodes.size).toBe(0);
    expect(h.win.location.pathname).toBe('/players');
    expect(h.assignCalls).toEqual(['https://www.bracket-magic.com/t/SecretSlug123456789012']);

    // Follow-up synthetic popstate while unloading is suppressed.
    const pop = h.dispatchPopState();
    expect(pop.stopped).toBe(true);
    guard.dispose();
  });

  test('intercepts replaceState for bare /t and forces location.replace', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    guard.ensureHistoryGuard();
    guard.markInjected();
    h.addDomNode();

    h.win.history.replaceState(null, '', '/t');
    expect(h.nodes.size).toBe(0);
    expect(h.replaceCalls).toEqual(['https://www.bracket-magic.com/t']);
    expect(h.underlyingReplaceCalls).toEqual([]);
    guard.dispose();
  });

  test('intercepts popstate before tracker listeners, scrubs share URL before unload, and reloads', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    guard.markInjected();
    h.addDomNode();

    const trackerPopStates: string[] = [];
    h.win.addEventListener('popstate', () => {
      trackerPopStates.push(h.win.location.pathname);
    });

    h.setHref('https://www.bracket-magic.com/t/BackSlug01234567890123#bracket');
    const result = h.dispatchPopState();

    expect(result.stopped).toBe(true);
    expect(trackerPopStates).toEqual([]);
    expect(h.nodes.size).toBe(0);
    expect(h.nativeReplaceCalls).toEqual(['/']);
    expect(h.win.location.pathname).toBe('/');
    expect(h.replaceCalls).toEqual(['https://www.bracket-magic.com/t/BackSlug01234567890123#bracket']);
    guard.dispose();
  });

  test('intercepts plain share-link clicks and leaves modified, new-tab, and non-share clicks alone', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    guard.markInjected();
    h.addDomNode();

    expect(h.dispatchClick('/players')).toEqual({ prevented: false, stopped: false });
    expect(h.dispatchClick('/t/slug1', { metaKey: true })).toEqual({ prevented: false, stopped: false });
    expect(h.dispatchClick('/t/slug1', { targetAttr: '_blank' })).toEqual({ prevented: false, stopped: false });
    expect(h.dispatchClick('/t/slug1', { download: true })).toEqual({ prevented: false, stopped: false });
    expect(h.assignCalls).toEqual([]);

    expect(h.dispatchClick('/t/slug1')).toEqual({ prevented: true, stopped: true });
    expect(h.nodes.size).toBe(0);
    expect(h.assignCalls).toEqual(['https://www.bracket-magic.com/t/slug1']);
    guard.dispose();
  });

  test('enforceForPathname reloads once when share pathname is reached with active LeetLytics', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/t/FallbackSlug0123456789');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    h.addDomNode();

    expect(guard.enforceForPathname('/t/FallbackSlug0123456789')).toBe(true);
    expect(guard.enforceForPathname('/t/FallbackSlug0123456789')).toBe(false);
    expect(guard.isActive()).toBe(true);
    expect(h.nodes.size).toBe(0);
    expect(h.nativeReplaceCalls).toEqual(['/']);
    expect(h.replaceCalls).toEqual(['https://www.bracket-magic.com/t/FallbackSlug0123456789']);
    guard.dispose();
    expect(h.popstateListeners).toHaveLength(0);
    expect(h.pageshowListeners).toHaveLength(0);
    expect(h.clickListeners).toHaveLength(0);
  });

  test('enforceForPathname catches a share window.location even while usePathname still reports /', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/t/PreHydrationSlug012345');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    h.addDomNode();

    expect(guard.enforceForPathname('/')).toBe(true);
    expect(h.nodes.size).toBe(0);
    expect(h.nativeReplaceCalls).toEqual(['/']);
    expect(h.replaceCalls).toEqual(['https://www.bracket-magic.com/t/PreHydrationSlug012345']);
    guard.dispose();
  });

  test('resets the navigation latch on persisted pageshow after bfcache restore', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    guard.ensureHistoryGuard();
    guard.markInjected();
    h.addDomNode();

    // Navigating to a share route latches navigatingToShare while unloading.
    h.win.history.pushState(null, '', '/t/SecretSlug123456789012');
    expect(h.assignCalls).toEqual(['https://www.bracket-magic.com/t/SecretSlug123456789012']);
    expect(h.underlyingPushCalls).toEqual([]);

    // A non-persisted pageshow does not release the latch.
    h.dispatchPageShow(false);
    h.win.history.pushState(null, '', '/players');
    h.win.history.replaceState(null, '', '/players?ignored=1');
    expect(h.underlyingPushCalls).toEqual([]);
    expect(h.underlyingReplaceCalls).toEqual([]);
    expect(h.dispatchPopState().stopped).toBe(true);

    // Restoring the document from bfcache fires persisted pageshow:
    // clears the latch without forcing another share navigation.
    h.dispatchPageShow(true);
    expect(h.assignCalls).toEqual(['https://www.bracket-magic.com/t/SecretSlug123456789012']);
    expect(h.replaceCalls).toEqual([]);

    // Non-share pushState, replaceState, and popstate resume normally.
    h.win.history.pushState(null, '', '/players');
    expect(h.underlyingPushCalls).toEqual(['/players']);
    expect(h.win.location.pathname).toBe('/players');

    h.win.history.replaceState(null, '', '/players?tab=lists');
    expect(h.underlyingReplaceCalls).toEqual(['/players?tab=lists']);
    expect(h.dispatchPopState().stopped).toBe(false);

    // Share-route clicks still force a clean document navigation because the page remains tracked.
    expect(h.dispatchClick('/t/SecondSlug123456789012')).toEqual({ prevented: true, stopped: true });
    expect(h.assignCalls).toEqual([
      'https://www.bracket-magic.com/t/SecretSlug123456789012',
      'https://www.bracket-magic.com/t/SecondSlug123456789012',
    ]);

    // Persisted pageshow also re-ensures history wrappers if anything wrapped history after the guard.
    const trackerSeen: string[] = [];
    const beforeTrackerPush = h.win.history.pushState;
    h.win.history.pushState = function lateTrackerPush(data, unused, url) {
      const res = beforeTrackerPush.call(this, data, unused, url);
      trackerSeen.push(h.win.location.pathname);
      return res;
    };
    h.dispatchPageShow(true);

    h.win.history.pushState(null, '', '/tournament/new');
    expect(trackerSeen).toEqual(['/tournament/new']);

    h.win.history.pushState(null, '', '/t/ThirdSlug1234567890123');
    expect(trackerSeen).toEqual(['/tournament/new']);
    expect(h.assignCalls).toEqual([
      'https://www.bracket-magic.com/t/SecretSlug123456789012',
      'https://www.bracket-magic.com/t/SecondSlug123456789012',
      'https://www.bracket-magic.com/t/ThirdSlug1234567890123',
    ]);

    guard.dispose();
    expect(h.popstateListeners).toHaveLength(0);
    expect(h.pageshowListeners).toHaveLength(0);
    expect(h.clickListeners).toHaveLength(0);
  });
});
