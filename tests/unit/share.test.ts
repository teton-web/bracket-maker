import { describe, expect, spyOn, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  SHARE_USER_HEADER,
  createShare,
  listShares,
  revokeShare,
  revokeShareRequest,
} from '@/lib/share/handlers';
import { createMemoryShareStore } from '@/lib/share/memory-store';
import { MAX_OG_INPUT_CODE_UNITS, renderShareImage, sanitizeOgText } from '@/lib/share/og-image';
import { loadSharedTournament } from '@/lib/share/server';
import { SHARE_SLUG_BYTES, SHARE_SLUG_PATTERN, createShareSlug, isShareSlug, sharePath } from '@/lib/share/slug';
import {
  analyticsRouteFor,
  filterAnalyticsEvent,
  isAnalyticsExcludedPath,
  isSensitiveAuthPath,
  isSharePath,
  shouldLoadAnalytics,
} from '@/lib/share/privacy';
import {
  DEFAULT_NAVIGATION_RECOVERY_MS,
  createLeetLyticsShareGuard,
  resolveSameOriginExcludedUrl,
  resolveSameOriginShareUrl,
  type ShareGuardClickEvent,
  type ShareGuardDocument,
  type ShareGuardNavigateEvent,
  type ShareGuardNavigation,
  type ShareGuardPageHideEvent,
  type ShareGuardPageShowEvent,
  type ShareGuardPopStateEvent,
  type ShareGuardRemovableNode,
  type ShareGuardWindow,
} from '@/lib/share/leetlytics-guard';
import { summarizeTournament } from '@/lib/share/summary';
import { getTournamentWinner } from '@/lib/champion';
import { putRecord } from '@/lib/sync/handlers';
import { createMemorySyncStore } from '@/lib/sync/memory-store';
import { SYNC_USER_HEADER } from '@/lib/sync/types';
import { generateBracket, updateMatchResult } from '@/lib/bracket';
import {
  MAX_LEGACY_ROUND_ROBIN_PLAYERS,
  MAX_ROUND_ROBIN_PLAYERS,
  MAX_ROUND_ROBIN_ROUNDS,
  MAX_TOURNAMENT_MATCHES,
  PlayerSchema,
} from '@/lib/validators';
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

const post = (body: unknown, headers: Record<string, string> = {}, user: string | null = ALICE) =>
  new Request('http://localhost/api/shares', {
    method: 'POST',
    headers: {
      Origin: 'http://localhost',
      'Content-Type': 'application/json',
      ...(user !== null ? { [SHARE_USER_HEADER]: user } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const list = (tournamentId: string, user: string | null = ALICE) =>
  new Request(`http://localhost/api/shares?tournamentId=${tournamentId}`, {
    headers: user !== null ? { [SHARE_USER_HEADER]: user } : {},
  });
const del = (body: unknown, headers: Record<string, string> = {}, user: string | null = ALICE) =>
  new Request('http://localhost/api/shares', {
    method: 'DELETE',
    headers: {
      Origin: 'http://localhost',
      'Content-Type': 'application/json',
      ...(user !== null ? { [SHARE_USER_HEADER]: user } : {}),
      ...headers,
    },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('share API', () => {
  test('401 without a session, 503 without a database', async () => {
    const { deps } = setup();
    expect((await createShare(deps(null), post({ tournamentId: 't1' }))).status).toBe(401);
    expect((await listShares(deps(null), list('t1'))).status).toBe(401);
    expect((await revokeShare(deps(null), 'slug000000000000000001')).status).toBe(401);
    expect((await revokeShareRequest(deps(null), del({ slug: 'slug000000000000000001' }))).status).toBe(401);
    expect((await createShare(deps(ALICE, null), post({ tournamentId: 't1' }))).status).toBe(503);
    expect((await revokeShareRequest(deps(ALICE, null), del({ slug: 'slug000000000000000001' }))).status).toBe(503);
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

    // Revoking through DELETE /api/shares with JSON body avoids putting the slug in the URL path
    expect((await revokeShareRequest(deps(ALICE), del({ slug: share.slug }))).status).toBe(204);
    // Revoking twice, or a slug that never existed, is a 404
    expect((await revokeShareRequest(deps(ALICE), del({ slug: share.slug }))).status).toBe(404);
    expect((await revokeShareRequest(deps(ALICE), del({ slug: 'nope000000000000000000' }))).status).toBe(404);
    expect((await revokeShare(deps(ALICE), 'nope000000000000000000')).status).toBe(404);
    const after = await (await listShares(deps(ALICE), list('t1'))).json();
    expect(after.shares.map((s: { slug: string }) => s.slug)).toEqual(['slug000000000000000002']);
  });

  test("other users can't share, list or revoke someone else's tournament or link", async () => {
    const { sync, shares, deps } = setup();
    await sync.insert('tournaments', ALICE, { id: 't1', name: 'Cup', data: tournamentData('t1') });
    const { share } = await (await createShare(deps(ALICE), post({ tournamentId: 't1' }))).json();

    expect((await createShare(deps(BOB), post({ tournamentId: 't1' }, {}, BOB))).status).toBe(404);
    expect((await listShares(deps(BOB), list('t1', BOB))).status).toBe(404);
    expect((await revokeShareRequest(deps(BOB), del({ slug: share.slug }, {}, BOB))).status).toBe(404);
    expect((await revokeShare(deps(BOB), share.slug)).status).toBe(404);
    // Same answer as a tournament that doesn't exist at all
    expect(await (await createShare(deps(BOB), post({ tournamentId: 't1' }, {}, BOB))).json()).toEqual(
      await (await createShare(deps(BOB), post({ tournamentId: 'missing' }, {}, BOB))).json()
    );
    // Alice's link still works
    expect((await loadSharedTournament(share.slug, () => shares))?.id).toBe('t1');
  });

  test('binds share list, create, and revoke requests to the initiating account and rejects mismatches before store lookup', async () => {
    const { sync, shares, deps } = setup();
    // Both Alice and Bob hold a synced tournament with the exact same ID
    await sync.insert('tournaments', ALICE, { id: 'same-id', name: 'Alice Cup', data: tournamentData('same-id', 'Alice Cup') });
    await sync.insert('tournaments', BOB, { id: 'same-id', name: 'Bob Cup', data: tournamentData('same-id', 'Bob Cup') });
    const { share: bobShare } = await (await createShare(deps(BOB), post({ tournamentId: 'same-id' }, {}, BOB))).json();

    let storeLookups = 0;
    const spyingDeps = {
      getUserId: async () => BOB,
      getStore: () => {
        storeLookups++;
        return shares;
      },
      newSlug: () => 'unusedslug000000000001',
    };

    // Request initiated by Alice arriving under Bob's session -> 403 before store/tournament lookup
    const listRes = await listShares(spyingDeps, list('same-id', ALICE));
    expect(listRes.status).toBe(403);
    expect(await listRes.json()).toEqual({ error: 'user-mismatch' });

    const createRes = await createShare(spyingDeps, post({ tournamentId: 'same-id' }, {}, ALICE));
    expect(createRes.status).toBe(403);
    expect(await createRes.json()).toEqual({ error: 'user-mismatch' });

    const revokeRes = await revokeShareRequest(spyingDeps, del({ slug: bobShare.slug }, {}, ALICE));
    expect(revokeRes.status).toBe(403);
    expect(await revokeRes.json()).toEqual({ error: 'user-mismatch' });

    // Missing account-binding header is also rejected with 403 before store lookup
    expect((await listShares(spyingDeps, list('same-id', null))).status).toBe(403);
    expect((await createShare(spyingDeps, post({ tournamentId: 'same-id' }, {}, null))).status).toBe(403);
    expect((await revokeShareRequest(spyingDeps, del({ slug: bobShare.slug }, {}, null))).status).toBe(403);
    expect(storeLookups).toBe(0);

    // Bob still has exactly his original share link (no new row created, original not revoked)
    expect((await shares.listActive(BOB, 'same-id')).map((s) => s.slug)).toEqual([bobShare.slug]);
    expect(await shares.listActive(ALICE, 'same-id')).toEqual([]);
  });

  test('rejects bad input', async () => {
    const { deps } = setup();
    expect((await createShare(deps(ALICE), post('not json'))).status).toBe(400);
    expect((await createShare(deps(ALICE), post({}))).status).toBe(400);
    expect((await createShare(deps(ALICE), post({ tournamentId: 'bad id!' }))).status).toBe(400);
    expect((await listShares(deps(ALICE), list('bad%20id'))).status).toBe(404);
    expect((await revokeShare(deps(ALICE), '../secret')).status).toBe(404);
    expect((await revokeShareRequest(deps(ALICE), del('not json'))).status).toBe(400);
    expect((await revokeShareRequest(deps(ALICE), del({ slug: '../secret' }))).status).toBe(404);
    expect((await revokeShareRequest(deps(ALICE), del({ slug: 'slug000000000000000001' }, { Origin: 'https://other.example' }))).status).toBe(403);
    expect((await revokeShareRequest(deps(ALICE), del({ slug: 'slug000000000000000001' }, { 'Content-Type': 'text/plain' }))).status).toBe(415);
  });

  test('share button sends revocation slug in JSON body rather than URL pathname', () => {
    const source = readFileSync('components/share/ShareButton.tsx', 'utf8');
    expect(source).toContain("fetch('/api/shares'");
    expect(source).toContain('SHARE_USER_HEADER');
    expect(source).toContain('JSON.stringify({ slug })');
    expect(source).not.toContain('/api/shares/${');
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

  test('syncs, shares, and loads a max-size round-robin tournament', async () => {
    const { sync, shares, deps } = setup();
    const players: Player[] = Array.from({ length: MAX_ROUND_ROBIN_PLAYERS }, (_, i) => ({
      id: `rr-p${i + 1}`,
      name: `Player ${i + 1}`,
      seed: i + 1,
    }));
    const matches = generateBracket(players, 'round-robin');
    const payload = tournamentData('rr-max', 'Max Round Robin', {
      format: 'round-robin',
      status: 'active',
      players,
      matches,
    });

    const synced = await putRecord(
      { getUserId: async () => ALICE, getStore: () => sync },
      'tournaments',
      'rr-max',
      new Request('http://localhost/api/sync/tournaments/rr-max', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', [SYNC_USER_HEADER]: ALICE },
        body: JSON.stringify({ data: payload, base: null }),
      })
    );
    expect(synced.status).toBe(201);

    const created = await createShare(deps(ALICE), post({ tournamentId: 'rr-max' }));
    expect(created.status).toBe(201);
    const { share } = await created.json();

    const loaded = await loadSharedTournament(share.slug, () => shares);
    expect(loaded).not.toBeNull();
    expect(loaded?.players).toHaveLength(MAX_ROUND_ROBIN_PLAYERS);
    expect(loaded?.matches).toHaveLength((MAX_ROUND_ROBIN_PLAYERS * (MAX_ROUND_ROBIN_PLAYERS - 1)) / 2);
    expect(loaded?.matches.reduce((max, m) => Math.max(max, m.round), 0)).toBe(MAX_ROUND_ROBIN_ROUNDS);
  });

  test('keeps legacy round-robin and already-progressed Swiss shares readable and rejects over-count or unreachable rounds', async () => {
    const { sync, shares, deps } = setup();

    // Legacy 257-player round-robin with round 257 remains readable
    const legacyRRPlayers = Array.from({ length: 257 }, (_, i) => ({
      id: `p${i + 1}`,
      name: `Player ${i + 1}`,
      seed: i + 1,
    }));
    const legacyRR = tournamentData('rr-257', 'Legacy RR 257', {
      format: 'round-robin',
      status: 'active',
      players: legacyRRPlayers,
      matches: [
        {
          id: 'rr-r257-m1',
          bracket: 'round-robin',
          round: 257,
          position: 1,
          player1Id: 'p1',
          player2Id: 'p2',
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
    await sync.insert('tournaments', ALICE, { id: 'rr-257', name: 'Legacy RR 257', data: legacyRR });
    const { share: rrShare } = await (await createShare(deps(ALICE), post({ tournamentId: 'rr-257' }))).json();
    const loadedRR = await loadSharedTournament(rrShare.slug, () => shares);
    expect(loadedRR?.matches[0].round).toBe(257);

    // Legacy already-progressed Swiss above MAX_SWISS_CONFIGURED_ROUNDS stays readable without rewriting numberOfRounds
    const legacySwiss = tournamentData('sw-12', 'Legacy Swiss 12', {
      format: 'swiss',
      formatConfig: { numberOfRounds: 12 },
      status: 'active',
      currentSwissRound: 11,
      players: legacyRRPlayers.slice(0, 16),
      matches: Array.from({ length: 11 }, (_, idx) => ({
        id: `sw-r${idx + 1}`,
        bracket: 'swiss',
        round: idx + 1,
        position: 1,
        player1Id: 'p1',
        player2Id: 'p2',
        player1Score: 2,
        player2Score: 1,
        winnerId: 'p1',
        isBye: false,
        nextMatchId: null,
        nextMatchPosition: null,
        loserNextMatchId: null,
        loserNextMatchPosition: null,
      })),
    });
    await sync.insert('tournaments', ALICE, { id: 'sw-12', name: 'Legacy Swiss 12', data: legacySwiss });
    const { share: swShare } = await (await createShare(deps(ALICE), post({ tournamentId: 'sw-12' }))).json();
    const loadedSwiss = await loadSharedTournament(swShare.slug, () => shares);
    expect(loadedSwiss?.formatConfig?.numberOfRounds).toBe(12);
    expect(loadedSwiss?.currentSwissRound).toBe(11);

    // Unreachable fixed-round Swiss round fails closed
    const badSwiss = tournamentData('sw-bad', 'Bad Swiss', {
      format: 'swiss',
      formatConfig: { numberOfRounds: 3 },
      status: 'active',
      currentSwissRound: 4,
      players: legacyRRPlayers.slice(0, 16),
      matches: [
        {
          id: 'sw-r4',
          bracket: 'swiss',
          round: 4,
          position: 1,
          player1Id: 'p1',
          player2Id: 'p2',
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
    await sync.insert('tournaments', ALICE, { id: 'sw-bad', name: 'Bad Swiss', data: badSwiss });
    const { share: badSwShare } = await (await createShare(deps(ALICE), post({ tournamentId: 'sw-bad' }))).json();
    expect(await loadSharedTournament(badSwShare.slug, () => shares)).toBeNull();

    // Over-count stored tournament fails closed without parsing elements
    const overCount = tournamentData('t-over', 'Over Count', {
      matches: Array(MAX_TOURNAMENT_MATCHES + 1).fill(0),
    });
    await sync.insert('tournaments', ALICE, { id: 't-over', name: 'Over Count', data: overCount });
    const { share: overShare } = await (await createShare(deps(ALICE), post({ tournamentId: 't-over' }))).json();
    const playerSpy = spyOn(PlayerSchema, 'safeParse');
    try {
      expect(await loadSharedTournament(overShare.slug, () => shares)).toBeNull();
      expect(playerSpy).toHaveBeenCalledTimes(0);
    } finally {
      playerSpy.mockRestore();
    }
  });

  test('loads legacy no-format round-robin shares up to MAX_LEGACY_ROUND_ROBIN_PLAYERS and rejects above', async () => {
    const { sync, shares, deps } = setup();
    const makePlayers = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: `p${i + 1}`,
        name: `Player ${i + 1}`,
        seed: i + 1,
      }));
    const makeRRMatches = (playerCount: number, count: number) => {
      const maxRound = playerCount % 2 === 1 ? playerCount : playerCount - 1;
      return Array.from({ length: count }, (_, i) => ({
        id: `rr-m${i + 1}`,
        bracket: 'round-robin',
        round: (i % maxRound) + 1,
        position: 1,
        player1Id: 'p1',
        player2Id: 'p2',
        player1Score: null,
        player2Score: null,
        winnerId: null,
        isBye: false,
        nextMatchId: null,
        nextMatchPosition: null,
        loserNextMatchId: null,
        loserNextMatchPosition: null,
      }));
    };

    // Legacy 112-player no-format round-robin (6,216 matches > MAX_TOURNAMENT_MATCHES)
    const legacy112: Record<string, unknown> = {
      ...tournamentData('rr-no-fmt-112', 'Legacy No-Format 112', {
        status: 'active',
        players: makePlayers(112),
        matches: makeRRMatches(112, (112 * 111) / 2),
      }),
    };
    delete legacy112.format;
    await sync.insert('tournaments', ALICE, { id: 'rr-no-fmt-112', name: 'Legacy No-Format 112', data: legacy112 });
    const { share: share112 } = await (await createShare(deps(ALICE), post({ tournamentId: 'rr-no-fmt-112' }))).json();
    const loaded112 = await loadSharedTournament(share112.slug, () => shares);
    expect(loaded112).not.toBeNull();
    expect(loaded112?.format).toBe('round-robin');
    expect(loaded112?.matches).toHaveLength(6216);

    // Legacy max-size no-format round-robin (512 players, round 511, > MAX_TOURNAMENT_MATCHES)
    const legacy512: Record<string, unknown> = {
      ...tournamentData('rr-no-fmt-512', 'Legacy No-Format 512', {
        status: 'active',
        players: makePlayers(MAX_LEGACY_ROUND_ROBIN_PLAYERS),
        matches: makeRRMatches(MAX_LEGACY_ROUND_ROBIN_PLAYERS, MAX_TOURNAMENT_MATCHES + 500),
      }),
    };
    delete legacy512.format;
    await sync.insert('tournaments', ALICE, { id: 'rr-no-fmt-512', name: 'Legacy No-Format 512', data: legacy512 });
    const { share: share512 } = await (await createShare(deps(ALICE), post({ tournamentId: 'rr-no-fmt-512' }))).json();
    const loaded512 = await loadSharedTournament(share512.slug, () => shares);
    expect(loaded512).not.toBeNull();
    expect(loaded512?.format).toBe('round-robin');
    expect(loaded512?.players).toHaveLength(MAX_LEGACY_ROUND_ROBIN_PLAYERS);
    expect(loaded512?.matches).toHaveLength(MAX_TOURNAMENT_MATCHES + 500);

    // Over MAX_LEGACY_ROUND_ROBIN_PLAYERS fails closed before element parsing
    const overLegacy: Record<string, unknown> = {
      ...tournamentData('rr-no-fmt-513', 'Legacy Over', {
        status: 'active',
        players: makePlayers(MAX_LEGACY_ROUND_ROBIN_PLAYERS + 1),
        matches: makeRRMatches(MAX_LEGACY_ROUND_ROBIN_PLAYERS + 1, MAX_TOURNAMENT_MATCHES + 1),
      }),
    };
    delete overLegacy.format;
    await sync.insert('tournaments', ALICE, { id: 'rr-no-fmt-513', name: 'Legacy Over', data: overLegacy });
    const { share: shareOver } = await (await createShare(deps(ALICE), post({ tournamentId: 'rr-no-fmt-513' }))).json();
    const playerSpy = spyOn(PlayerSchema, 'safeParse');
    try {
      expect(await loadSharedTournament(shareOver.slug, () => shares)).toBeNull();
      expect(playerSpy).toHaveBeenCalledTimes(0);
    } finally {
      playerSpy.mockRestore();
    }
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

    // Auth and account routes are excluded from analytics
    for (const excluded of [
      '/auth',
      '/auth/sign-in',
      '/auth/sign-up',
      '/auth/forgot-password',
      '/auth/reset-password',
      '/auth/verify-email',
      '/%61uth/sign-in',
      '/account',
      '/account/settings',
      '/%61ccount',
    ]) {
      expect(isSensitiveAuthPath(excluded)).toBe(true);
      expect(isAnalyticsExcludedPath(excluded)).toBe(true);
      expect(shouldLoadAnalytics(excluded)).toBe(false);
      expect(filterAnalyticsEvent({ type: 'pageview', url: `https://www.bracket-magic.com${excluded}` })).toBeNull();
      expect(analyticsRouteFor(excluded, {})).toBeNull();
    }
    // Unrelated prefix-sharing routes stay tracked
    for (const allowed of ['/authors', '/accounting', '/tournament/auth']) {
      expect(isSensitiveAuthPath(allowed)).toBe(false);
      expect(shouldLoadAnalytics(allowed)).toBe(true);
    }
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

function createGuardHarness(
  initialHref = 'https://www.bracket-magic.com/',
  options: {
    withNavigation?: boolean;
    onAssign?: (url: string) => void;
    onReplace?: (url: string) => void;
  } = {}
) {
  let currentUrl = new URL(initialHref);
  const assignCalls: string[] = [];
  const replaceCalls: string[] = [];
  const nativeReplaceCalls: Array<string | URL | null | undefined> = [];
  const underlyingPushCalls: Array<string | URL | null | undefined> = [];
  const underlyingReplaceCalls: Array<string | URL | null | undefined> = [];
  const popstateListeners: Array<{ fn: (event: ShareGuardPopStateEvent) => void; capture: boolean }> = [];
  const pageshowListeners: Array<{ fn: (event: ShareGuardPageShowEvent) => void; capture: boolean }> = [];
  const pagehideListeners: Array<{ fn: (event: ShareGuardPageHideEvent) => void; capture: boolean }> = [];
  const clickListeners: Array<{ fn: (event: ShareGuardClickEvent) => void; capture: boolean }> = [];
  const navigateListeners: Array<(event: ShareGuardNavigateEvent) => void> = [];
  const navigateErrorListeners: Array<() => void> = [];
  let nextTimerId = 1;
  const pendingTimers = new Map<number, { fn: () => void; ms: number }>();

  const setTimeoutMock = (callback: () => void, ms: number): number => {
    const id = nextTimerId++;
    pendingTimers.set(id, { fn: callback, ms });
    return id;
  };

  const clearTimeoutMock = (handle: unknown): void => {
    pendingTimers.delete(handle as number);
  };

  const flushTimers = (): number => {
    const queued = Array.from(pendingTimers.entries());
    pendingTimers.clear();
    for (const [, entry] of queued) {
      entry.fn();
    }
    return queued.length;
  };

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
    type: 'pagehide',
    listener: (event: ShareGuardPageHideEvent) => void,
    options?: boolean | AddEventListenerOptions
  ): void;
  function addWindowListener(
    type: 'popstate' | 'pageshow' | 'pagehide',
    listener:
      | ((event: ShareGuardPopStateEvent) => void)
      | ((event: ShareGuardPageShowEvent) => void)
      | ((event: ShareGuardPageHideEvent) => void),
    options?: boolean | AddEventListenerOptions
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    if (type === 'popstate') {
      popstateListeners.push({ fn: listener as (event: ShareGuardPopStateEvent) => void, capture });
    } else if (type === 'pageshow') {
      pageshowListeners.push({ fn: listener as (event: ShareGuardPageShowEvent) => void, capture });
    } else {
      pagehideListeners.push({ fn: listener as (event: ShareGuardPageHideEvent) => void, capture });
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
    type: 'pagehide',
    listener: (event: ShareGuardPageHideEvent) => void,
    options?: boolean | EventListenerOptions
  ): void;
  function removeWindowListener(
    type: 'popstate' | 'pageshow' | 'pagehide',
    listener:
      | ((event: ShareGuardPopStateEvent) => void)
      | ((event: ShareGuardPageShowEvent) => void)
      | ((event: ShareGuardPageHideEvent) => void),
    options?: boolean | EventListenerOptions
  ): void {
    const capture = typeof options === 'boolean' ? options : Boolean(options?.capture);
    if (type === 'popstate') {
      const index = popstateListeners.findIndex((entry) => entry.fn === listener && entry.capture === capture);
      if (index !== -1) popstateListeners.splice(index, 1);
    } else if (type === 'pageshow') {
      const index = pageshowListeners.findIndex((entry) => entry.fn === listener && entry.capture === capture);
      if (index !== -1) pageshowListeners.splice(index, 1);
    } else {
      const index = pagehideListeners.findIndex((entry) => entry.fn === listener && entry.capture === capture);
      if (index !== -1) pagehideListeners.splice(index, 1);
    }
  }

  function addNavigationListener(
    type: 'navigate',
    listener: (event: ShareGuardNavigateEvent) => void
  ): void;
  function addNavigationListener(type: 'navigateerror', listener: () => void): void;
  function addNavigationListener(
    type: 'navigate' | 'navigateerror',
    listener: ((event: ShareGuardNavigateEvent) => void) | (() => void)
  ): void {
    if (type === 'navigate') {
      navigateListeners.push(listener as (event: ShareGuardNavigateEvent) => void);
    } else {
      navigateErrorListeners.push(listener as () => void);
    }
  }

  function removeNavigationListener(
    type: 'navigate',
    listener: (event: ShareGuardNavigateEvent) => void
  ): void;
  function removeNavigationListener(type: 'navigateerror', listener: () => void): void;
  function removeNavigationListener(
    type: 'navigate' | 'navigateerror',
    listener: ((event: ShareGuardNavigateEvent) => void) | (() => void)
  ): void {
    if (type === 'navigate') {
      const index = navigateListeners.indexOf(listener as (event: ShareGuardNavigateEvent) => void);
      if (index !== -1) navigateListeners.splice(index, 1);
    } else {
      const index = navigateErrorListeners.indexOf(listener as () => void);
      if (index !== -1) navigateErrorListeners.splice(index, 1);
    }
  }

  const navigation: ShareGuardNavigation | undefined = options.withNavigation
    ? {
        addEventListener: addNavigationListener,
        removeEventListener: removeNavigationListener,
      }
    : undefined;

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
        options.onAssign?.(url);
      },
      replace(url: string) {
        replaceCalls.push(url);
        options.onReplace?.(url);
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
    ...(navigation ? { navigation } : {}),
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

  const dispatchPageHide = (persisted: boolean) => {
    const event: ShareGuardPageHideEvent = { persisted };
    const ordered = [
      ...pagehideListeners.filter((entry) => entry.capture),
      ...pagehideListeners.filter((entry) => !entry.capture),
    ];
    for (const entry of ordered) {
      entry.fn(event);
    }
  };

  const dispatchNavigate = (event: ShareGuardNavigateEvent) => {
    for (const listener of [...navigateListeners]) {
      listener(event);
    }
  };

  const dispatchNavigateError = () => {
    for (const listener of [...navigateErrorListeners]) {
      listener();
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
    dispatchPageHide,
    dispatchNavigate,
    dispatchNavigateError,
    dispatchClick,
    setHref,
    setTimeout: setTimeoutMock,
    clearTimeout: clearTimeoutMock,
    pendingTimers,
    flushTimers,
    popstateListeners,
    pageshowListeners,
    pagehideListeners,
    navigateListeners,
    navigateErrorListeners,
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
    expect(h.pagehideListeners).toHaveLength(0);
    expect(h.clickListeners).toHaveLength(0);
  });

  test('releases the latch via fallback recovery when a forced share navigation does not unload', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
      setTimeout: h.setTimeout,
      clearTimeout: h.clearTimeout,
    });
    guard.ensureHistoryGuard();
    guard.markInjected();
    h.addDomNode();

    // Start a forced share navigation that returns 204 (or cancels without Navigation API):
    // no pagehide and no persisted pageshow ever fire.
    h.win.history.pushState(null, '', '/t/NoContentSlug123456789');
    expect(h.assignCalls).toEqual(['https://www.bracket-magic.com/t/NoContentSlug123456789']);
    expect(h.pendingTimers.size).toBe(1);
    expect(Array.from(h.pendingTimers.values())[0]?.ms).toBe(DEFAULT_NAVIGATION_RECOVERY_MS);

    // While still latched in the same turn, history updates, popstate, and retry clicks stay suppressed.
    h.win.history.pushState(null, '', '/players');
    h.win.history.replaceState(null, '', '/players?ignored=1');
    expect(h.underlyingPushCalls).toEqual([]);
    expect(h.underlyingReplaceCalls).toEqual([]);
    expect(h.dispatchPopState().stopped).toBe(true);
    expect(h.dispatchClick('/t/IgnoredWhileLatched12')).toEqual({ prevented: true, stopped: true });
    expect(h.assignCalls).toEqual(['https://www.bracket-magic.com/t/NoContentSlug123456789']);

    // Simulate a late tracker wrapping history before the recovery timer fires.
    const trackerSeen: string[] = [];
    const beforeTrackerPush = h.win.history.pushState;
    h.win.history.pushState = function lateTrackerPush(data, unused, url) {
      const res = beforeTrackerPush.call(this, data, unused, url);
      trackerSeen.push(h.win.location.pathname);
      return res;
    };

    // Once the recovery timer runs because the tracked document stayed mounted,
    // SPA history methods, popstate, and share-link retries all work again.
    expect(h.flushTimers()).toBe(1);
    expect(h.pendingTimers.size).toBe(0);

    h.win.history.pushState(null, '', '/players');
    expect(h.underlyingPushCalls).toEqual(['/players']);
    expect(trackerSeen).toEqual(['/players']);
    expect(h.win.location.pathname).toBe('/players');

    h.win.history.replaceState(null, '', '/players?tab=lists');
    expect(h.underlyingReplaceCalls).toEqual(['/players?tab=lists']);
    expect(h.dispatchPopState().stopped).toBe(false);

    // Retrying a share link forces a clean document navigation without leaking to the tracker.
    expect(h.dispatchClick('/t/RetrySlug1234567890123')).toEqual({ prevented: true, stopped: true });
    expect(trackerSeen).toEqual(['/players']);
    expect(h.assignCalls).toEqual([
      'https://www.bracket-magic.com/t/NoContentSlug123456789',
      'https://www.bracket-magic.com/t/RetrySlug1234567890123',
    ]);
    expect(h.pendingTimers.size).toBe(1);

    // dispose cancels any pending recovery timer and removes all listeners.
    guard.dispose();
    expect(h.pendingTimers.size).toBe(0);
    expect(h.popstateListeners).toHaveLength(0);
    expect(h.pageshowListeners).toHaveLength(0);
    expect(h.pagehideListeners).toHaveLength(0);
    expect(h.clickListeners).toHaveLength(0);
  });

  test('releases the latch immediately on Navigation API aborts and ignores stale pre-navigation errors', () => {
    let abortController = new AbortController();
    let emitStaleNavigateError = false;
    let preventNextNavigate = false;
    let throwOnNextAssign = false;

    const h = createGuardHarness('https://www.bracket-magic.com/', {
      withNavigation: true,
      onAssign() {
        if (throwOnNextAssign) {
          throwOnNextAssign = false;
          throw new Error('blocked navigation');
        }
        if (emitStaleNavigateError) {
          emitStaleNavigateError = false;
          // Chromium fires navigateerror for an uncompleted 204 navigation synchronously
          // inside location.assign before firing navigate for the new navigation.
          h.dispatchNavigateError();
        }
        abortController = new AbortController();
        h.dispatchNavigate({
          defaultPrevented: preventNextNavigate,
          signal: abortController.signal,
        });
        preventNextNavigate = false;
      },
    });
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
      setTimeout: h.setTimeout,
      clearTimeout: h.clearTimeout,
    });
    guard.ensureHistoryGuard();
    guard.markInjected();

    // 1. Aborting the in-flight navigation signal (Escape / window.stop()) clears the latch
    //    and cancels the fallback timer immediately without waiting for timers or pageshow.
    h.win.history.pushState(null, '', '/t/CancelledSlug123456789');
    expect(h.pendingTimers.size).toBe(1);
    expect(h.dispatchPopState().stopped).toBe(true);

    abortController.abort();
    expect(h.pendingTimers.size).toBe(0);
    h.win.history.pushState(null, '', '/players');
    expect(h.underlyingPushCalls).toEqual(['/players']);
    expect(h.dispatchPopState().stopped).toBe(false);

    // 2. A stale synchronous navigateerror during the next assign does NOT prematurely
    //    unlatch the new navigation, while an async navigateerror afterward DOES unlatch it.
    emitStaleNavigateError = true;
    expect(h.dispatchClick('/t/After204RetrySlug12345')).toEqual({ prevented: true, stopped: true });
    expect(h.dispatchPopState().stopped).toBe(true);
    expect(h.pendingTimers.size).toBe(1);

    h.dispatchNavigateError();
    expect(h.pendingTimers.size).toBe(0);
    expect(h.dispatchPopState().stopped).toBe(false);

    // 3. A synchronously defaultPrevented navigate event leaves the latch cleared immediately.
    preventNextNavigate = true;
    h.win.history.pushState(null, '', '/t/PreventedSlug123456789');
    expect(h.pendingTimers.size).toBe(0);
    expect(h.dispatchPopState().stopped).toBe(false);

    // 4. A synchronous throw from location.assign clears the latch before rethrowing.
    throwOnNextAssign = true;
    expect(() => h.win.history.pushState(null, '', '/t/ThrowingSlug1234567890')).toThrow('blocked navigation');
    expect(h.pendingTimers.size).toBe(0);
    h.win.history.replaceState(null, '', '/players?recovered=1');
    expect(h.underlyingReplaceCalls).toEqual(['/players?recovered=1']);

    guard.dispose();
    expect(h.navigateListeners).toHaveLength(0);
    expect(h.navigateErrorListeners).toHaveLength(0);
    expect(h.pagehideListeners).toHaveLength(0);
  });

  test('cancels fallback recovery on pagehide so bfcache stays latched until persisted pageshow', () => {
    const h = createGuardHarness('https://www.bracket-magic.com/');
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
      setTimeout: h.setTimeout,
      clearTimeout: h.clearTimeout,
    });
    guard.ensureHistoryGuard();
    guard.markInjected();

    h.win.history.pushState(null, '', '/t/BfCacheSlug12345678901');
    expect(h.pendingTimers.size).toBe(1);

    // Committing into bfcache fires pagehide and cancels the abort-recovery timer.
    h.dispatchPageHide(true);
    expect(h.pendingTimers.size).toBe(0);

    // While frozen/latched, history updates and popstate remain suppressed.
    h.win.history.pushState(null, '', '/players');
    expect(h.underlyingPushCalls).toEqual([]);
    expect(h.dispatchPopState().stopped).toBe(true);

    // Restoring from bfcache fires persisted pageshow and resets the latch.
    h.dispatchPageShow(true);
    h.win.history.pushState(null, '', '/players');
    expect(h.underlyingPushCalls).toEqual(['/players']);
    expect(h.dispatchPopState().stopped).toBe(false);

    guard.dispose();
  });

  test('forces clean document navigation when entering auth or account routes from a tracked page', () => {
    const loc = { href: 'https://www.bracket-magic.com/', origin: 'https://www.bracket-magic.com' };
    expect(resolveSameOriginExcludedUrl('/auth/sign-in', loc)).toBe('https://www.bracket-magic.com/auth/sign-in');
    expect(resolveSameOriginExcludedUrl('/auth/reset-password?email=a%40b.test', loc)).toBe(
      'https://www.bracket-magic.com/auth/reset-password?email=a%40b.test'
    );
    expect(resolveSameOriginExcludedUrl('/account', loc)).toBe('https://www.bracket-magic.com/account');
    expect(resolveSameOriginExcludedUrl('/authors', loc)).toBeNull();

    const h = createGuardHarness('https://www.bracket-magic.com/');
    const node = h.addDomNode();
    const guard = createLeetLyticsShareGuard({
      win: h.win,
      doc: h.doc,
      scriptId: 'leetlytics',
      scriptSrc,
      nativeReplaceState: h.nativeReplaceState,
    });
    guard.ensureHistoryGuard();
    guard.markInjected();

    // Clicking a Sign in link removes tracker nodes and forces full document load
    const click = h.dispatchClick('/auth/sign-in');
    expect(click.prevented).toBe(true);
    expect(click.stopped).toBe(true);
    expect(h.nodes.has(node)).toBe(false);
    expect(h.assignCalls).toEqual(['https://www.bracket-magic.com/auth/sign-in']);
    guard.dispose();

    // Client pushState into /auth/reset-password and /account also forces clean navigation
    for (const target of ['/auth/reset-password', '/account']) {
      const h2 = createGuardHarness('https://www.bracket-magic.com/');
      const guard2 = createLeetLyticsShareGuard({
        win: h2.win,
        doc: h2.doc,
        scriptId: 'leetlytics',
        scriptSrc,
        nativeReplaceState: h2.nativeReplaceState,
      });
      guard2.ensureHistoryGuard();
      guard2.markInjected();
      h2.win.history.pushState(null, '', target);
      expect(h2.assignCalls).toEqual([`https://www.bracket-magic.com${target}`]);
      expect(h2.underlyingPushCalls).toEqual([]);
      guard2.dispose();
    }
  });
});

describe('local-only OG preview rendering', () => {
  test('sanitizeOgText normalizes Latin accents, strips unsupported scripts, and applies fallbacks', () => {
    expect(sanitizeOgText('Café Finals — 2026', 80, 'Shared Tournament')).toBe('Cafe Finals - 2026');
    expect(sanitizeOgText('Cup 秘テスト 🏆', 80, 'Shared Tournament')).toBe('Cup');
    expect(sanitizeOgText('秘テスト', 80, 'Shared Tournament')).toBe('Shared Tournament');
    expect(sanitizeOgText('A'.repeat(100), 20, 'Shared Tournament')).toBe(`${'A'.repeat(17)}...`);
  });

  test('renders previews with unsupported-script names locally with network disabled and no sentinel logs', async () => {
    const sentinel = '秘テスト王者';
    const externalFetches: string[] = [];
    const loggedMessages: string[] = [];

    const origFetch = globalThis.fetch;
    const origError = console.error;
    const origWarn = console.warn;
    const origLog = console.log;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (url.startsWith('data:')) {
        return origFetch(input, init);
      }
      externalFetches.push(url);
      throw new Error(`network disabled: ${url}`);
    }) as typeof fetch;

    console.error = (...args: unknown[]) => {
      loggedMessages.push(args.map(String).join(' '));
    };
    console.warn = (...args: unknown[]) => {
      loggedMessages.push(args.map(String).join(' '));
    };
    console.log = (...args: unknown[]) => {
      loggedMessages.push(args.map(String).join(' '));
    };

    try {
      const tournament = playedTournament('single-elimination', 4);
      const mixed: Tournament = {
        ...tournament,
        name: `Spring Cup ${sentinel} 🏆`,
        players: tournament.players.map((p, idx) => (idx === 0 ? { ...p, name: `Ace ${sentinel} 🏅` } : p)),
      };
      const pureUnsupported: Tournament = {
        ...tournament,
        name: sentinel,
        players: tournament.players.map((p, idx) => (idx === 0 ? { ...p, name: sentinel } : p)),
      };

      for (const candidate of [mixed, pureUnsupported]) {
        const res = await renderShareImage('AAAAAAAAAAAAAAAAAAAAAA', async () => candidate);
        expect(res.status).toBe(200);
        expect(res.headers.get('cache-control')).toBe('no-store');
        const bytes = new Uint8Array(await res.arrayBuffer());
        expect(bytes.byteLength).toBeGreaterThan(100);
        // PNG magic header
        expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
      }

      expect(externalFetches).toEqual([]);
      expect(loggedMessages.join('\n')).not.toContain(sentinel);
    } finally {
      globalThis.fetch = origFetch;
      console.error = origError;
      console.warn = origWarn;
      console.log = origLog;
    }
  });

  test('share reader fails closed when two roster entries assign one player id to different groups', async () => {
    const sync = createMemorySyncStore();
    const shares = createMemoryShareStore(sync);
    const badGroupTournament = {
      id: 't-dup-group',
      name: 'Inconsistent Groups',
      format: 'group-knockout',
      formatConfig: { groupCount: 2, advancePerGroup: 1 },
      status: 'active',
      players: [
        { id: 'p1', name: 'Alice A', seed: 1, groupId: 'group-1' },
        { id: 'p1', name: 'Alice B', seed: 2, groupId: 'group-2' },
        { id: 'p2', name: 'Bob', seed: 3, groupId: 'group-2' },
      ],
      matches: [
        {
          id: 'gm-1',
          bracket: 'group',
          round: 1,
          position: 1,
          player1Id: 'p1',
          player2Id: 'p2',
          player1Score: null,
          player2Score: null,
          winnerId: null,
          isBye: false,
          groupId: 'group-2',
          nextMatchId: null,
          nextMatchPosition: null,
          loserNextMatchId: null,
          loserNextMatchPosition: null,
        },
      ],
      createdAt: '2026-01-01T00:00:00.000Z',
      completedAt: null,
    };

    await sync.insert('tournaments', 'user-alice', {
      id: 't-dup-group',
      name: 'Inconsistent Groups',
      data: badGroupTournament,
    });
    const slug = 'BBBBBBBBBBBBBBBBBBBBBB';
    await shares.create('user-alice', 't-dup-group', slug);

    expect(await loadSharedTournament(slug, () => shares)).toBeNull();
    const imgRes = await renderShareImage(slug, (s) => loadSharedTournament(s, () => shares));
    expect(imgRes.status).toBe(404);
  });

  test('bounds long Unicode titles to a surrogate-safe prefix before normalization while rendering valid previews', async () => {
    const origNormalize = String.prototype.normalize;
    const nfkdInputs: string[] = [];
    const allNormalizeLengths: number[] = [];

    String.prototype.normalize = function (this: string, form?: string) {
      allNormalizeLengths.push(this.length);
      if (form === 'NFKD') {
        nfkdInputs.push(this);
      }
      return origNormalize.call(this, form);
    };

    try {
      // Surrogate pair straddling MAX_OG_INPUT_CODE_UNITS - 1 must not be split
      const straddling = `${'A'.repeat(MAX_OG_INPUT_CODE_UNITS - 1)}🏆${'B'.repeat(50_000)}`;
      const sanitizedStraddling = sanitizeOgText(straddling, 80, 'Shared Tournament');
      expect(sanitizedStraddling).toBe(`${'A'.repeat(77)}...`);
      expect(nfkdInputs).toHaveLength(1);
      expect(nfkdInputs[0].length).toBe(MAX_OG_INPUT_CODE_UNITS - 1);
      expect(/[\uD800-\uDFFF]/.test(nfkdInputs[0])).toBe(false);

      nfkdInputs.length = 0;
      allNormalizeLengths.length = 0;

      const base = playedTournament('single-elimination', 4);
      const longTitle = `Spring Café ${'é'.repeat(50)}${'\uFDFD'.repeat(200_000)}`;
      const longChampion = `Champion ${'ü'.repeat(40)}${'\uFDFD'.repeat(100_000)}`;
      const longTournament: Tournament = {
        ...base,
        name: longTitle,
        players: base.players.map((p, idx) => (idx === 0 ? { ...p, name: longChampion } : p)),
      };

      const res = await renderShareImage('CCCCCCCCCCCCCCCCCCCCCC', async () => longTournament);
      expect(res.status).toBe(200);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.byteLength).toBeGreaterThan(100);
      expect(Array.from(bytes.slice(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);

      expect(nfkdInputs.length).toBeGreaterThanOrEqual(4);
      for (const value of nfkdInputs) {
        expect(value.length).toBeLessThanOrEqual(MAX_OG_INPUT_CODE_UNITS);
      }
      for (const len of allNormalizeLengths) {
        expect(len).toBeLessThanOrEqual(MAX_OG_INPUT_CODE_UNITS);
      }
    } finally {
      String.prototype.normalize = origNormalize;
    }
  });
});
